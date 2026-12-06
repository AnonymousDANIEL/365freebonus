import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isSafeImageUrl } from "./image-url";
import { getSqlite } from "./sqlite";
import { publicWithdrawalUrl } from "./withdrawal-fetch";
import type { AdminWithdrawalSource, PublicWithdrawalFeed, WithdrawalRecord } from "./withdrawal-types";

const MINUTE = 60_000;
const REGION_RETRY_MS = MINUTE;
const RETENTION = 24 * 60 * MINUTE;
const MAX_SOURCE_ROWS = 100;
const initialized = new WeakSet<DatabaseSync>();
const visible = "b.published=1 AND (b.publish_at IS NULL OR b.publish_at<=?)";
const sourceUrl = "COALESCE(b.withdrawal_url,b.link)";
const currentSource = `b.id=s.brand_id AND ${sourceUrl}=s.source_url`;
export type WithdrawalClaim = { brandId: string; url: string; fetchUrl: string; lease: string };
export type WithdrawalOutcome = WithdrawalRecord[] | "unsupported" | "region-restricted" | "failed";

// The directory can link straight to a referral. Inspect the homepage only for this
// recognized one-segment format. An explicit source and tenant-specific paths stay exact.
function referralHomepage(link: string): string | null {
  if (!/^https?:\/\/[^/?#@\\\s]+\/rf\d+\/?(?:[?#][^\s]*)?$/i.test(link)) return null;
  try {
    const url = new URL(link);
    if (url.port || url.username || url.password) return null;
    url.protocol = "https:";
    return publicWithdrawalUrl(url.origin).href;
  } catch { return null; }
}

function effectiveUrl(configured: string, customUrl: string | null) {
  return customUrl ?? referralHomepage(configured) ?? configured;
}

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
      occurred_at INTEGER, first_seen_at INTEGER NOT NULL, position INTEGER NOT NULL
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
    if (!db.prepare("PRAGMA table_info(brands)").all().some(column => column.name === "withdrawal_url")) {
      db.exec("ALTER TABLE brands ADD COLUMN withdrawal_url TEXT");
    }
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='withdrawal_reset_brand_source_v2'").get()) {
      // Old results from RF links were checked on the referral page. Clear only those
      // snapshots/leases so the worker checks their homepage immediately on rollout.
      const old = db.prepare(`SELECT s.brand_id, b.link FROM withdrawal_sources s JOIN brands b ON ${currentSource}
        WHERE b.withdrawal_url IS NULL`).all() as { brand_id: string; link: string }[];
      const clear = db.prepare("DELETE FROM withdrawal_sources WHERE brand_id=?");
      for (const source of old) if (referralHomepage(source.link)) clear.run(source.brand_id);
      db.exec(`DROP TRIGGER IF EXISTS withdrawal_reset_brand_source;
        CREATE TRIGGER withdrawal_reset_brand_source_v2 AFTER UPDATE OF link,withdrawal_url,published,publish_at ON brands
        WHEN COALESCE(OLD.withdrawal_url,OLD.link) IS NOT COALESCE(NEW.withdrawal_url,NEW.link)
          OR (OLD.withdrawal_url IS NULL) <> (NEW.withdrawal_url IS NULL)
          OR OLD.published<>NEW.published OR OLD.publish_at IS NOT NEW.publish_at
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

export function listAdminWithdrawalSources(now = Date.now(), db = getSqlite()): AdminWithdrawalSource[] {
  ensureSchema(db, now);
  const rows = db.prepare(`WITH sources AS (
      SELECT b.id AS brandId,b.name AS brandName,b.link AS brandUrl,b.withdrawal_url AS customUrl,b.sort_order,
        s.verified_at,s.region_restricted_at,s.failures,s.lease_until,s.next_check_at,NULLIF(s.last_checked_at,0) AS checkedAt,
        (SELECT COUNT(*) FROM withdrawal_records r WHERE r.brand_id=s.brand_id
          AND s.verified_at>=? AND COALESCE(r.occurred_at,r.first_seen_at)>=?) AS recordCount
      FROM brands b LEFT JOIN withdrawal_sources s ON ${currentSource} WHERE ${visible}
    ) SELECT brandId,brandName,brandUrl,customUrl,checkedAt,recordCount,
      CASE WHEN lease_until>? THEN 'checking' WHEN region_restricted_at>0 THEN 'restricted'
           WHEN failures>0 THEN 'failed' WHEN verified_at>0 THEN CASE WHEN recordCount>0 THEN 'ok' ELSE 'empty' END
           WHEN next_check_at>0 THEN 'unsupported' ELSE 'pending' END AS status
      FROM sources ORDER BY sort_order,brandName,brandId`).all(now - RETENTION, now - RETENTION, now, now);
  return (rows as Omit<AdminWithdrawalSource, "effectiveUrl">[]).map(source => ({
    ...source, effectiveUrl: effectiveUrl(source.brandUrl, source.customUrl),
  }));
}

/** Set a private source override without changing the directory's public visit link. */
export function saveAdminWithdrawalSource(brandId: string, url: string | null, expectedUrl: string | null, now = Date.now(), db = getSqlite()) {
  let normalized: string | null = null;
  if (url !== null) {
    try {
      if (url.length > 2048 || !/^https:\/\//i.test(url) || /[\u0000-\u0020\u007f\\]/.test(url)) throw new Error();
      normalized = publicWithdrawalUrl(url).href;
      if (normalized.length > 2048) throw new Error();
    } catch { throw new WithdrawalSettingsError(400, "请输入有效的公开 HTTPS 网页链接（限 2048 个字符）。"); }
  }
  ensureSchema(db, now);
  transaction(db, () => {
    const brand = db.prepare(`SELECT b.withdrawal_url AS customUrl FROM brands b WHERE b.id=? AND ${visible}`)
      .get(brandId, now) as { customUrl: string | null } | undefined;
    if (!brand) throw new WithdrawalSettingsError(404, "品牌不存在或尚未发布。");
    if (brand.customUrl === normalized) return;
    if (brand.customUrl !== expectedUrl) throw new WithdrawalSettingsError(409, "来源链接已更改，请刷新后再保存。");
    db.prepare("UPDATE brands SET withdrawal_url=? WHERE id=?").run(normalized, brandId);
  });
}

/** A lease binds the public brand, exact configured link and this particular attempt. */
export function claimWithdrawalSources(limit: number, now = Date.now(), db = getSqlite()): WithdrawalClaim[] {
  ensureSchema(db, now);
  return transaction(db, () => {
    const rows = db.prepare(`SELECT b.id,${sourceUrl} AS link,b.withdrawal_url AS customUrl FROM brands b
      LEFT JOIN withdrawal_sources s ON ${currentSource}
      WHERE ${visible} AND (lower(${sourceUrl}) LIKE 'https://%' OR lower(${sourceUrl}) LIKE 'http://%')
        AND COALESCE(s.next_check_at,0)<=? AND COALESCE(s.lease_until,0)<=?
      ORDER BY COALESCE(s.next_check_at,0),b.sort_order,b.id LIMIT ?`)
      .all(now, now, now, limit) as { id: string; link: string; customUrl: string | null }[];
    const reserve = db.prepare(`INSERT INTO withdrawal_sources(brand_id,source_url,lease,lease_until)
      VALUES(?,?,?,?) ON CONFLICT(brand_id) DO UPDATE SET lease=excluded.lease,lease_until=excluded.lease_until`);
    return rows.map(row => {
      const lease = randomUUID();
      reserve.run(row.id, row.link, lease, now + 2 * MINUTE);
      return { brandId: row.id, url: row.link, fetchUrl: effectiveUrl(row.link, row.customUrl), lease };
    });
  });
}

function validatedRows(claim: WithdrawalClaim, records: WithdrawalRecord[], now: number) {
  const unique = new Map<string, WithdrawalRecord>();
  if (records.length > 500) throw new RangeError("Oversized withdrawal snapshot");
  for (const record of records) {
    if (!record || typeof record.key !== "string" || !record.key || record.key.length > 512
      || typeof record.amount !== "string" || !/^\d{1,20}(?:\.\d{1,8})?$/.test(record.amount) || !/[1-9]/.test(record.amount)
      || typeof record.currency !== "string" || !/^[A-Z]{3}$/.test(record.currency)
      || (record.occurredAt !== null && (!Number.isSafeInteger(record.occurredAt) || record.occurredAt <= 0 || record.occurredAt > now + MINUTE))) {
      throw new TypeError("Invalid withdrawal snapshot");
    }
    // Only this opaque, source-specific identity is stored. No source member, bank or transaction reference is published.
    const id = createHash("sha256").update(JSON.stringify([claim.brandId, claim.url, record.key])).digest("hex");
    const existing = unique.get(id);
    if (existing && (existing.amount !== record.amount || existing.currency !== record.currency || existing.occurredAt !== record.occurredAt)) {
      throw new TypeError("Conflicting withdrawal identity");
    }
    unique.set(id, record);
  }
  return unique;
}

export function finishWithdrawalCheck(claim: WithdrawalClaim, outcome: WithdrawalOutcome, now = Date.now(), db = getSqlite()) {
  ensureSchema(db, now);
  return transaction(db, () => {
    const source = db.prepare(`SELECT s.failures FROM withdrawal_sources s JOIN brands b ON ${currentSource}
      WHERE s.brand_id=? AND s.source_url=? AND s.lease=? AND s.lease_until>? AND ${visible}`)
      .get(claim.brandId, claim.url, claim.lease, now, now) as { failures: number } | undefined;
    if (!source) return false;
    if (Array.isArray(outcome)) {
      const records = validatedRows(claim, outcome, now);
      const previous = db.prepare("SELECT id,first_seen_at FROM withdrawal_records WHERE brand_id=?")
        .all(claim.brandId) as { id: string; first_seen_at: number }[];
      const firstSeen = new Map(previous.map(row => [row.id, row.first_seen_at]));
      db.prepare("DELETE FROM withdrawal_records WHERE brand_id=?").run(claim.brandId);
      const insert = db.prepare(`INSERT INTO withdrawal_records(id,brand_id,amount,currency,occurred_at,first_seen_at,position)
        VALUES(?,?,?,?,?,?,?)`);
      let position = 0;
      for (const [id, record] of records) {
        if (position >= MAX_SOURCE_ROWS) break;
        insert.run(id, claim.brandId, record.amount, record.currency, record.occurredAt, firstSeen.get(id) ?? now, position++);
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
      const failures = Math.min(10, source.failures + 1);
      const retryMinutes = Math.min(15, 2 ** (failures - 1));
      db.prepare("UPDATE withdrawal_sources SET last_checked_at=?,next_check_at=?,failures=?,region_restricted_at=0,lease='',lease_until=0 WHERE brand_id=?")
        .run(now, now + retryMinutes * MINUTE, failures, claim.brandId);
    }
    return true;
  });
}

/** Reads local snapshots only. Each result is joined to its currently published brand and link. */
export function getPublicWithdrawalFeed(now = Date.now(), db = getSqlite()): PublicWithdrawalFeed {
  ensureSchema(db, now);
  const cutoff = now - RETENTION, late = now - 3 * MINUTE;
  const sources = db.prepare(`SELECT MAX(s.verified_at) AS checkedAt,
      MAX(s.failures>0 OR (s.verified_at>0 AND s.verified_at<?)) AS delayed,
      COUNT(*) FILTER (WHERE s.region_restricted_at>0) AS restrictedSources, MAX(s.region_restricted_at) AS lastAttemptAt
    FROM withdrawal_sources s JOIN brands b ON ${currentSource} WHERE ${visible}`)
    .get(late, now) as { checkedAt: number | null; delayed: number | null; restrictedSources: number; lastAttemptAt: number | null };
  const rows = db.prepare(`WITH ranked AS (
      SELECT r.id,b.name AS brandName,b.slug AS brandSlug,b.image_url AS logoUrl,r.amount,r.currency,
        r.occurred_at AS occurredAt,s.verified_at AS checkedAt,
        (s.failures>0 OR s.verified_at<?) AS stale,b.sort_order,
        row_number() OVER (PARTITION BY b.id ORDER BY r.occurred_at DESC,r.position) AS brand_rank
      FROM withdrawal_records r JOIN withdrawal_sources s ON s.brand_id=r.brand_id JOIN brands b ON ${currentSource}
      WHERE ${visible} AND s.verified_at>=? AND COALESCE(r.occurred_at,r.first_seen_at)>=?
    ) SELECT id,brandName,brandSlug,logoUrl,amount,currency,occurredAt,checkedAt,stale FROM ranked
    ORDER BY brand_rank,occurredAt DESC,sort_order,brandName,id LIMIT 500`).all(late, now, cutoff, cutoff) as {
      id: string; brandName: string; brandSlug: string; logoUrl: string; amount: string; currency: string;
      occurredAt: number | null; checkedAt: number; stale: number;
    }[];
  const items = rows.map(row => ({ ...row, logoUrl: isSafeImageUrl(row.logoUrl) ? row.logoUrl : "", stale: row.stale === 1 }));
  const checkedAt = sources.checkedAt || null;
  return {
    items, checkedAt, stale: items.some(item => item.stale) || (!items.length && sources.delayed === 1),
    ...(sources.restrictedSources && sources.lastAttemptAt ? { restrictedSources: sources.restrictedSources, lastAttemptAt: sources.lastAttemptAt } : {}),
  };
}
