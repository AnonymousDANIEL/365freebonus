import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { publishWithdrawalChange } from "./withdrawal-events";
import { isSafeImageUrl } from "./image-url";
import { getSqlite } from "./sqlite";
import { normalizedWithdrawalGame } from "./withdrawal-parser";
import { normalizeWithdrawalSourceUrl } from "./withdrawal-fetch";
import type { AdminWithdrawalSource, PublicWithdrawalFeed, WithdrawalRecord } from "./withdrawal-types";

const MINUTE = 60_000;
const REGION_RETRY_MS = MINUTE;
const ACTIVE_CHECK_MS = 10_000;
const QUIET_CHECK_MS = 30_000;
type Change = Parameters<typeof publishWithdrawalChange>[0];
const RETENTION = 24 * 60 * MINUTE;
const MAX_SOURCE_ROWS = 100;
const ADMIN_PREVIEW_LIMIT = 10;
const initialized = new WeakSet<DatabaseSync>();
const visible = "b.published=1 AND (b.publish_at IS NULL OR b.publish_at<=?)";
const currentSource = "b.id=s.brand_id AND b.withdrawal_url=s.source_url";
export type WithdrawalClaim = { brandId: string; url: string; lease: string };
export type WithdrawalOutcome = WithdrawalRecord[] | "unsupported" | "region-restricted" | "failed" | { retryAfterAt: number };

export class WithdrawalSettingsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function ensureSchema(db: DatabaseSync, now: number) {
  if (initialized.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS withdrawal_sources (
      brand_id TEXT PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
      source_url TEXT NOT NULL,
      next_check_at INTEGER NOT NULL DEFAULT 0,
      verified_at INTEGER NOT NULL DEFAULT 0,
      last_checked_at INTEGER NOT NULL DEFAULT 0,
      region_restricted_at INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      lease TEXT NOT NULL DEFAULT '',
      lease_until INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS withdrawal_records (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL REFERENCES withdrawal_sources(brand_id) ON DELETE CASCADE,
      amount TEXT NOT NULL, currency TEXT NOT NULL,
      occurred_at INTEGER, first_seen_at INTEGER NOT NULL, position INTEGER NOT NULL,
      game TEXT, arrival_order INTEGER NOT NULL DEFAULT 0, last_seen_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS withdrawal_records_brand ON withdrawal_records(brand_id);`);
  transaction(db, () => {
    const columns = db.prepare("PRAGMA table_info(withdrawal_sources)").all();
    if (!columns.some(column => column.name === "region_restricted_at")) {
      db.exec("ALTER TABLE withdrawal_sources ADD COLUMN region_restricted_at INTEGER NOT NULL DEFAULT 0");
      db.prepare("UPDATE withdrawal_sources SET next_check_at=0 WHERE verified_at=0 AND lease_until<=?").run(now);
    }
    if (!columns.some(column => column.name === "last_checked_at")) {
      db.exec("ALTER TABLE withdrawal_sources ADD COLUMN last_checked_at INTEGER NOT NULL DEFAULT 0");
      db.exec("UPDATE withdrawal_sources SET last_checked_at=MAX(verified_at,region_restricted_at)");
    }
    // The digest tracks visible content/status only. A source check timestamp alone never sends a notification.
    for (const [name, definition] of [
      ["state_digest", "TEXT NOT NULL DEFAULT ''"], ["observable_due_at", "INTEGER NOT NULL DEFAULT 0"],
      ["quiet_checks", "INTEGER NOT NULL DEFAULT 0"], ["retry_after_at", "INTEGER NOT NULL DEFAULT 0"],
    ]) if (!columns.some(column => column.name === name)) db.exec("ALTER TABLE withdrawal_sources ADD COLUMN " + name + " " + definition);
    db.exec("CREATE INDEX IF NOT EXISTS withdrawal_observable_due ON withdrawal_sources(observable_due_at) WHERE observable_due_at>0");
    const recordColumns = new Set(db.prepare("PRAGMA table_info(withdrawal_records)").all().map(c => c.name));
    if (!recordColumns.has("game")) db.exec("ALTER TABLE withdrawal_records ADD COLUMN game TEXT");
    if (!recordColumns.has("last_seen_at")) {
      db.exec(`ALTER TABLE withdrawal_records ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0;
        UPDATE withdrawal_records SET last_seen_at=COALESCE((SELECT verified_at FROM withdrawal_sources
          WHERE brand_id=withdrawal_records.brand_id),first_seen_at)`);
    }
    if (!recordColumns.has("arrival_order")) {
      // The old snapshots recorded discovery time and source position, but had no cross-source
      // sequence for ties. Keep their available ordering and retain every existing public ID.
      db.exec(`ALTER TABLE withdrawal_records ADD COLUMN arrival_order INTEGER NOT NULL DEFAULT 0;
        WITH batches AS (SELECT id,rowid AS rid,first_seen_at,position,
          MAX(rowid) OVER (PARTITION BY first_seen_at,brand_id) AS batch FROM withdrawal_records),
        numbered AS MATERIALIZED (SELECT rid,ROW_NUMBER() OVER (
          ORDER BY first_seen_at,batch,position DESC,id) AS seq FROM batches)
        UPDATE withdrawal_records SET arrival_order=(SELECT seq FROM numbered WHERE rid=withdrawal_records.rowid)`);
    }
    db.exec("CREATE INDEX IF NOT EXISTS withdrawal_records_arrival ON withdrawal_records(arrival_order DESC)");
    if (!db.prepare("PRAGMA table_info(brands)").all().some(column => column.name === "withdrawal_url")) {
      db.exec("ALTER TABLE brands ADD COLUMN withdrawal_url TEXT");
    }
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='withdrawal_reset_explicit_source_v3'").get()) {
      // Retire snapshots and active claims linked only to the directory's visit URL.
      // Previously saved explicit sources, their records and their schedules remain intact.
      db.exec(`DROP TRIGGER IF EXISTS withdrawal_reset_brand_source;
        DROP TRIGGER IF EXISTS withdrawal_reset_brand_source_v2;
        DELETE FROM withdrawal_sources WHERE NOT EXISTS (
          SELECT 1 FROM brands b WHERE b.id=withdrawal_sources.brand_id
          AND b.withdrawal_url=withdrawal_sources.source_url
        );
        CREATE TRIGGER withdrawal_reset_explicit_source_v3 AFTER UPDATE OF withdrawal_url,published,publish_at ON brands
        WHEN OLD.withdrawal_url IS NOT NEW.withdrawal_url OR OLD.published<>NEW.published OR OLD.publish_at IS NOT NEW.publish_at
        BEGIN DELETE FROM withdrawal_sources WHERE brand_id=OLD.id; END;`);
    }
    // Shorten already queued regional retries without replacing claims or changing the last check.
    db.prepare(`UPDATE withdrawal_sources SET next_check_at=region_restricted_at+?
      WHERE region_restricted_at>0 AND next_check_at>region_restricted_at+?`).run(REGION_RETRY_MS, REGION_RETRY_MS);
  });
  initialized.add(db);
}

function transaction<T>(db: DatabaseSync, work: () => T) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Numeric operations diagnostic. Never include private source URLs in the worker log. */
export function getWithdrawalSourceCoverage(now = Date.now(), db = getSqlite()): { configured: number; published: number } {
  ensureSchema(db, now);
  return db.prepare(`SELECT COUNT(*) FILTER (WHERE lower(b.withdrawal_url) LIKE 'https://%') AS configured,
    COUNT(*) AS published FROM brands b WHERE ${visible}`).get(now) as { configured: number; published: number };
}

// Count and list the same retained records for the selected brand using the public feed's discovery order.
const adminRecordFilter = "r.brand_id=s.brand_id AND s.verified_at>=? AND COALESCE(r.occurred_at,r.first_seen_at)>=?";
const adminRecordList = `(SELECT json_group_array(json_object('id',id,'amount',amount,'currency',currency,'game',game,'occurredAt',occurred_at))
           FROM (SELECT r.id,r.amount,r.currency,r.game,r.occurred_at FROM withdrawal_records r
             WHERE ${adminRecordFilter} ORDER BY r.first_seen_at DESC,r.arrival_order DESC LIMIT ?))`;

export function getAdminWithdrawalRecords(brandId: string, now = Date.now(), db = getSqlite()) {
  ensureSchema(db, now);
  const cutoff = now - RETENTION;
  const row = db.prepare(`SELECT b.id AS brandId, NULLIF(s.verified_at,0) AS verifiedAt, s.state_digest AS revision, ${adminRecordList} AS items
    FROM brands b LEFT JOIN withdrawal_sources s ON ${currentSource}
    WHERE b.id=? AND ${visible}`).get(cutoff, cutoff, MAX_SOURCE_ROWS, brandId, now) as
      { brandId: string; verifiedAt: number | null; revision: string | null; items: string } | undefined;
  if (!row) throw new WithdrawalSettingsError(404, "品牌不存在或尚未发布。");
  return { brandId: row.brandId, verifiedAt: row.verifiedAt, ...(row.revision ? { revision: row.revision } : {}), records: JSON.parse(row.items) as AdminWithdrawalSource["recentRecords"] };
}

export function listAdminWithdrawalSources(now = Date.now(), db = getSqlite()): AdminWithdrawalSource[] {
  ensureSchema(db, now);
  // Read the status, count and redacted preview from the same SQLite snapshot.
  const cutoff = now - RETENTION;
  const rows = db.prepare(`WITH sources AS (
      SELECT b.id AS brandId,b.name AS brandName,b.link AS brandUrl,b.withdrawal_url AS customUrl,b.sort_order,
        NULLIF(s.verified_at,0) AS verifiedAt,s.state_digest AS revision,s.region_restricted_at,s.failures,s.lease_until,s.next_check_at,
        NULLIF(s.last_checked_at,0) AS checkedAt,
        (SELECT COUNT(*) FROM withdrawal_records r WHERE ${adminRecordFilter}) AS recordCount,
        ${adminRecordList} AS preview
      FROM brands b LEFT JOIN withdrawal_sources s ON ${currentSource} WHERE ${visible}
    ) SELECT brandId,brandName,brandUrl,customUrl,customUrl AS effectiveUrl,checkedAt,verifiedAt,recordCount,preview,revision,
      CASE WHEN lease_until>? THEN NULL ELSE NULLIF(next_check_at,0) END AS nextCheckAt,
      CASE WHEN customUrl IS NULL THEN 'unconfigured' WHEN lease_until>? AND checkedAt IS NULL THEN 'checking'
           WHEN region_restricted_at>0 THEN 'restricted' WHEN failures>0 THEN 'failed'
           WHEN verifiedAt IS NOT NULL THEN CASE WHEN recordCount>0 THEN 'ok' ELSE 'empty' END
           WHEN next_check_at>0 THEN 'unsupported' ELSE 'pending' END AS status
      FROM sources ORDER BY sort_order,brandName,brandId`).all(cutoff, cutoff, cutoff, cutoff, ADMIN_PREVIEW_LIMIT, now, now, now) as unknown as (Omit<AdminWithdrawalSource, "recentRecords"> & { preview: string })[];
  return rows.map(({ preview, revision, ...source }) => ({ ...source, ...(revision ? { revision } : {}), recentRecords: JSON.parse(preview) }));
}

/** Set the independent private withdrawal source without changing the directory's public visit link. */
export function saveAdminWithdrawalSource(brandId: string, url: string | null, expectedUrl: string | null, now = Date.now(), db = getSqlite()) {
  let normalized: string | null;
  try { normalized = normalizeWithdrawalSourceUrl(url); }
  catch { throw new WithdrawalSettingsError(400, "请输入有效的公开 HTTPS 网页链接（限 2048 个字符）。"); }
  ensureSchema(db, now);
  const changed = transaction(db, () => {
    const brand = db.prepare(`SELECT b.slug,b.withdrawal_url AS customUrl FROM brands b WHERE b.id=? AND ${visible}`)
      .get(brandId, now) as { slug: string; customUrl: string | null } | undefined;
    if (!brand) throw new WithdrawalSettingsError(404, "品牌不存在或尚未发布。");
    if (brand.customUrl === normalized) return;
    if (brand.customUrl !== expectedUrl) throw new WithdrawalSettingsError(409, "来源链接已更改，请刷新后再保存。");
    db.prepare("UPDATE brands SET withdrawal_url=? WHERE id=?").run(normalized, brandId);
    return { brandSlug: brand.slug, publicChanged: brand.customUrl !== null, adminChanged: true };
  });
  if (changed) publishWithdrawalChange(changed);
}

/** A lease binds the public brand, exact configured link and this particular attempt. */
export function claimWithdrawalSources(limit: number, now = Date.now(), db = getSqlite()): WithdrawalClaim[] {
  ensureSchema(db, now);
  return transaction(db, () => {
    const host = (url: string) => { try { return new URL(url).hostname; } catch { return url; } };
    const held = db.prepare("SELECT source_url FROM withdrawal_sources WHERE lease_until>? OR retry_after_at>?").all(now, now);
    const busy = new Set(held.map(row => host(String(row.source_url))));
    const rows: { id: string; url: string }[] = [];
    const due = db.prepare(`SELECT b.id,b.withdrawal_url AS url FROM brands b
      LEFT JOIN withdrawal_sources s ON ${currentSource}
      WHERE ${visible} AND b.withdrawal_url IS NOT NULL AND lower(b.withdrawal_url) LIKE 'https://%'
        AND COALESCE(s.next_check_at,0)<=? AND COALESCE(s.lease_until,0)<=?
      ORDER BY COALESCE(s.next_check_at,0),b.sort_order,b.id`).iterate(now, now, now);
    for (const row of due) {
      if (rows.length >= limit) break;
      const url = String(row.url), hostname = host(url);
      if (!busy.has(hostname)) { rows.push({ id: String(row.id), url }); busy.add(hostname); }
    }
    const reserve = db.prepare(`INSERT INTO withdrawal_sources(brand_id,source_url,lease,lease_until)
      VALUES(?,?,?,?) ON CONFLICT(brand_id) DO UPDATE SET lease=excluded.lease,lease_until=excluded.lease_until`);
    return rows.map(row => {
      const lease = randomUUID();
      reserve.run(row.id, row.url, lease, now + 2 * MINUTE);
      return { brandId: row.id, url: row.url, lease };
    });
  });
}

function scopedId(claim: WithdrawalClaim, key: string) {
  return createHash("sha256").update(JSON.stringify([claim.brandId, claim.url, key])).digest("hex");
}

function validatedRows(claim: WithdrawalClaim, records: WithdrawalRecord[], now: number) {
  const unique = new Map<string, WithdrawalRecord>();
  if (records.length > 500) throw new RangeError("Oversized withdrawal snapshot");
  for (const record of records) {
    if (!record || typeof record.key !== "string" || !record.key || record.key.length > 512
      || (record.legacyKey !== undefined && (typeof record.legacyKey !== "string" || !/^[a-f0-9]{64}$/.test(record.legacyKey)))
      || typeof record.amount !== "string" || !/^\d{1,20}(?:\.\d{1,8})?$/.test(record.amount) || !/[1-9]/.test(record.amount)
      || typeof record.currency !== "string" || !/^[A-Z]{3}$/.test(record.currency)
      || (record.occurredAt !== null && (!Number.isSafeInteger(record.occurredAt) || record.occurredAt <= 0 || record.occurredAt > now + MINUTE))) {
      throw new TypeError("Invalid withdrawal snapshot");
    }
    // Only this opaque, source-specific identity is stored. No source member, bank or transaction reference is published.
    const id = scopedId(claim, record.key);
    const game = normalizedWithdrawalGame(record.game);
    const existing = unique.get(id);
    if (existing && (existing.amount !== record.amount || existing.currency !== record.currency || existing.occurredAt !== record.occurredAt || (existing.game && game && existing.game !== game))) {
      throw new TypeError("Conflicting withdrawal identity");
    }
    unique.set(id, { ...record, game: game ?? existing?.game ?? null });
  }
  return unique;
}

type SourceState = { brand_id: string; slug: string; verified_at: number; region_restricted_at: number;
  failures: number; last_checked_at: number; quiet_checks: number; state_digest: string };

function updateObservableState(db: DatabaseSync, brandId: string, now: number) {
  const source = db.prepare(`SELECT s.brand_id,b.slug,s.verified_at,s.region_restricted_at,s.failures,s.last_checked_at,s.quiet_checks,s.state_digest
    FROM withdrawal_sources s JOIN brands b ON ${currentSource} WHERE s.brand_id=? AND ${visible}`).get(brandId, now) as SourceState | undefined;
  if (!source) return;
  const cutoff = now - RETENTION;
  const rows = source.verified_at > 0 && source.verified_at >= cutoff ? db.prepare(`SELECT id,amount,currency,game,occurred_at,
    COALESCE(occurred_at,first_seen_at) AS ageAt FROM withdrawal_records WHERE brand_id=? AND COALESCE(occurred_at,first_seen_at)>=?
    ORDER BY first_seen_at DESC,arrival_order DESC`).all(brandId, cutoff) : [];
  const status = source.region_restricted_at ? "restricted" : source.failures ? "failed" : source.verified_at
    ? rows.length ? "ok" : "empty" : source.last_checked_at ? "unsupported" : "pending";
  const staleAt = source.verified_at + 3 * MINUTE + 1;
  const stale = source.failures > 0 || (source.verified_at > 0 && now >= staleAt);
  const digest = createHash("sha256").update(JSON.stringify([status, stale, rows])).digest("hex");
  const changed = source.state_digest !== digest;
  const deadlines = rows.map(row => Number(row.ageAt) + RETENTION + 1);
  if (rows.length) deadlines.push(source.verified_at + RETENTION + 1);
  if (source.verified_at && !stale) deadlines.push(staleAt);
  db.prepare("UPDATE withdrawal_sources SET state_digest=?,observable_due_at=? WHERE brand_id=?")
    .run(digest, deadlines.length ? Math.min(...deadlines) : 0, brandId);
  return { changed, source };
}

// Local deadlines can expire while an upstream is slow or in backoff. Do not leave an old record on an open page.
export function publishElapsedWithdrawalChanges(now = Date.now(), db = getSqlite()) {
  ensureSchema(db, now);
  const due = db.prepare("SELECT brand_id FROM withdrawal_sources WHERE observable_due_at>0 AND observable_due_at<=? ORDER BY observable_due_at LIMIT 64");
  if (!due.get(now)) return;
  const changes = transaction(db, () => {
    const notifications: Change[] = [];
    for (const { brand_id } of due.all(now)) {
      const result = updateObservableState(db, String(brand_id), now);
      if (result?.changed) notifications.push({ brandSlug: result.source.slug, publicChanged: true, adminChanged: true });
    }
    return notifications;
  });
  for (const change of changes) publishWithdrawalChange(change);
}

export function finishWithdrawalCheck(claim: WithdrawalClaim, outcome: WithdrawalOutcome, now = Date.now(), db = getSqlite()) {
  ensureSchema(db, now);
  const result = transaction(db, () => {
    const source = db.prepare(`SELECT s.failures FROM withdrawal_sources s JOIN brands b ON ${currentSource}
      WHERE s.brand_id=? AND s.source_url=? AND s.lease=? AND s.lease_until>? AND ${visible}`)
      .get(claim.brandId, claim.url, claim.lease, now, now) as { failures: number } | undefined;
    if (!source) return null;
    if (Array.isArray(outcome)) {
      const records = validatedRows(claim, outcome, now);
      if (!records.size) {
        db.prepare("DELETE FROM withdrawal_records WHERE brand_id=?").run(claim.brandId);
      } else {
        const previous = db.prepare("SELECT id,game FROM withdrawal_records WHERE brand_id=?")
          .all(claim.brandId) as { id: string; game: string | null }[];
        const known = new Map(previous.map(r => [r.id, r.game]));
        // Before game labels were collected, no-reference HTML rows only had amount/currency/time.
        // Enrich a previous ID in place only when a single labelled identity can account for it.
        const siblings = new Map<string, number>();
        for (const r of records.values()) if (r.legacyKey) siblings.set(r.legacyKey, (siblings.get(r.legacyKey) ?? 0) + 1);
        const forget = db.prepare("DELETE FROM withdrawal_records WHERE brand_id=? AND id=?");
        const seq = db.prepare("SELECT COALESCE(MAX(arrival_order),0) AS latest FROM withdrawal_records").get() as { latest: number };
        const insert = db.prepare(`INSERT INTO withdrawal_records(id,brand_id,amount,currency,game,occurred_at,first_seen_at,arrival_order,last_seen_at,position)
          VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET amount=excluded.amount,currency=excluded.currency,
          game=COALESCE(excluded.game,withdrawal_records.game),occurred_at=excluded.occurred_at,
          last_seen_at=excluded.last_seen_at,position=excluded.position`);
        let pos = 0;
        for (const [id, r] of records) {
          if (pos >= MAX_SOURCE_ROWS) break;
          let target = id;
          if (r.legacyKey && r.game && !known.has(id)) {
            const oldId = scopedId(claim, r.legacyKey);
            const previousGame = known.get(oldId);
            if (previousGame === r.game) target = oldId;
            else if (previousGame === null && !records.has(oldId)) {
              if (siblings.get(r.legacyKey) === 1) target = oldId;
              else forget.run(claim.brandId, oldId); // obsolete ambiguous summary
            }
          } else if (!r.game) {
            // A legacy value-based ID can already belong to a labelled row. A coexisting
            // unlabelled row with the same values must retain its own identity and display no label.
            const valueKey = createHash("sha256").update(JSON.stringify([
              "public-withdrawal", "values", r.currency, r.amount, r.occurredAt,
            ])).digest("hex");
            if (r.key === valueKey) {
              const anonymousId = scopedId(claim, "unlabelled:" + valueKey);
              if (known.get(id) || known.has(anonymousId)) target = anonymousId;
            }
          }
          // The first row of a new source batch is its newest. Rechecking never changes its discovery order.
          insert.run(target, claim.brandId, r.amount, r.currency, r.game ?? null, r.occurredAt, now,
            seq.latest + records.size - pos, now, pos);
          pos++;
        }
        // Keep recently observed withdrawals as they scroll off a provider's short homepage widget.
        // A continuously displayed old row remains known (and expired) until it leaves the source.
        db.prepare(`DELETE FROM withdrawal_records WHERE brand_id=? AND last_seen_at<>?
          AND COALESCE(occurred_at,first_seen_at)<?`).run(claim.brandId, now, now - RETENTION);
        db.prepare(`DELETE FROM withdrawal_records WHERE id IN (SELECT id FROM withdrawal_records
          WHERE brand_id=? ORDER BY (last_seen_at=?) DESC,first_seen_at DESC,arrival_order DESC LIMIT -1 OFFSET ?)`)
          .run(claim.brandId, now, MAX_SOURCE_ROWS);
      }
      db.prepare("UPDATE withdrawal_sources SET verified_at=?,last_checked_at=?,next_check_at=?,region_restricted_at=0,failures=0,lease='',lease_until=0 WHERE brand_id=?")
        .run(now, now, now + MINUTE, claim.brandId);
    } else if (outcome === "unsupported" || outcome === "region-restricted") {
      const restricted = outcome === "region-restricted";
      // A hidden or restricted widget revokes the previous public snapshot immediately.
      db.prepare("DELETE FROM withdrawal_records WHERE brand_id=?").run(claim.brandId);
      db.prepare("UPDATE withdrawal_sources SET last_checked_at=?,next_check_at=?,region_restricted_at=?,verified_at=0,failures=0,lease='',lease_until=0 WHERE brand_id=?")
        .run(now, now + (restricted ? REGION_RETRY_MS : 30 * MINUTE), restricted ? now : 0, claim.brandId);
    } else {
      const retryAfter = typeof outcome === 'object' && Number.isSafeInteger(outcome.retryAfterAt) ? Math.max(0, outcome.retryAfterAt) : 0;
      const failures = Math.min(10, source.failures + 1);
      const retryMinutes = Math.min(15, 2 ** (failures - 1));
      db.prepare("UPDATE withdrawal_sources SET last_checked_at=?,next_check_at=?,retry_after_at=?,failures=?,region_restricted_at=0,lease='',lease_until=0 WHERE brand_id=?")
        .run(now, Math.max(retryAfter, now + retryMinutes * MINUTE), retryAfter, failures, claim.brandId);
    }
    const observed = updateObservableState(db, claim.brandId, now)!;
    if (Array.isArray(outcome)) {
      const quiet = observed.changed ? 0 : Math.min(2, observed.source.quiet_checks + 1);
      const delay = Math.min(QUIET_CHECK_MS, ACTIVE_CHECK_MS * (quiet + 1));
      db.prepare("UPDATE withdrawal_sources SET quiet_checks=?,next_check_at=?,retry_after_at=0 WHERE brand_id=?").run(quiet, now + delay, claim.brandId);
    }
    return observed;
  });
  if (result?.changed) publishWithdrawalChange({ brandSlug: result.source.slug, publicChanged: true, adminChanged: true });
  return result !== null;
}

/** Reads local snapshots only. The brand filter is applied before aggregation and before the row limit. */
function readPublicFeed(db: DatabaseSync, now: number, slug?: string): PublicWithdrawalFeed {
  const cutoff = now - RETENTION, late = now - 3 * MINUTE;
  const brandFilter = slug === undefined ? "" : " AND b.slug=?";
  const brandArgs = slug === undefined ? [] : [slug];
  const sources = db.prepare(`SELECT MAX(s.verified_at) AS checkedAt,
      MAX(s.failures>0 OR (s.verified_at>0 AND s.verified_at<?)) AS delayed,
      COUNT(*) FILTER (WHERE s.region_restricted_at>0) AS restrictedSources, MAX(s.region_restricted_at) AS lastAttemptAt
    FROM withdrawal_sources s JOIN brands b ON ${currentSource} WHERE ${visible}${brandFilter}`)
    .get(late, now, ...brandArgs) as { checkedAt: number | null; delayed: number | null; restrictedSources: number; lastAttemptAt: number | null };
  const rows = db.prepare(`SELECT r.id,b.name AS brandName,b.slug AS brandSlug,b.image_url AS logoUrl,
      r.amount,r.currency,r.game,r.occurred_at AS occurredAt,r.last_seen_at AS checkedAt,
      (s.failures>0 OR s.verified_at<?) AS stale
    FROM withdrawal_records r JOIN withdrawal_sources s ON s.brand_id=r.brand_id JOIN brands b ON ${currentSource}
    WHERE ${visible}${brandFilter} AND s.verified_at>=? AND COALESCE(r.occurred_at,r.first_seen_at)>=?
    ORDER BY r.first_seen_at DESC,r.arrival_order DESC LIMIT ?`).all(late, now, ...brandArgs, cutoff, cutoff, slug === undefined ? 500 : MAX_SOURCE_ROWS) as {
      id: string; brandName: string; brandSlug: string; logoUrl: string; amount: string; currency: string; game: string | null;
      occurredAt: number | null; checkedAt: number; stale: number;
    }[];
  const items = rows.map(row => ({ ...row, logoUrl: isSafeImageUrl(row.logoUrl) ? row.logoUrl : "", stale: row.stale === 1 }));
  const checkedAt = sources.checkedAt || null;
  return {
    items, checkedAt, stale: items.some(item => item.stale) || (!items.length && sources.delayed === 1),
    ...(sources.restrictedSources && sources.lastAttemptAt ? { restrictedSources: sources.restrictedSources, lastAttemptAt: sources.lastAttemptAt } : {}),
  };
}

export function getPublicWithdrawalFeed(now = Date.now(), db = getSqlite()): PublicWithdrawalFeed {
  ensureSchema(db, now);
  return readPublicFeed(db, now);
}

/** A visible brand without records still has its own empty list. Hidden and unknown brands return null. */
export function getPublicBrandWithdrawalFeed(slug: string, now = Date.now(), db = getSqlite()): PublicWithdrawalFeed | null {
  ensureSchema(db, now);
  if (!db.prepare(`SELECT 1 FROM brands b WHERE b.slug=? AND ${visible}`).get(slug, now)) return null;
  return readPublicFeed(db, now, slug);
}
