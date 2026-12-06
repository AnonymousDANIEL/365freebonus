import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { normalizeWithdrawalSourceUrl } from "./withdrawal-fetch";

type Entry = { brandId: string; slug: string; url: string };
type Result = { status: "applied" | "already-applied"; changed: number; unchanged: number; total: number };

function invalid(): never { throw new Error("Invalid withdrawal source import"); }
function record(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

// This manifest comes only from deployment configuration. Never derive a withdrawal source from a visitor URL.
export function applyWithdrawalSourceImport(db: DatabaseSync, manifest: string): Result {
  if (typeof manifest !== "string" || manifest.length > 256_000) invalid();
  const data: unknown = JSON.parse(manifest);
  if (!record(data) || typeof data.batch !== "string" || !/^[a-z0-9][a-z0-9_.-]{0,95}$/i.test(data.batch)
    || !Array.isArray(data.entries) || !data.entries.length || data.entries.length > 256) invalid();
  const ids = new Set<string>(), slugs = new Set<string>(), urls = new Set<string>();
  const entries: Entry[] = data.entries.map((e: unknown) => {
    if (!record(e) || typeof e.brandId !== "string" || typeof e.slug !== "string" || typeof e.url !== "string"
      || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(e.brandId) || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(e.slug)) invalid();
    const url = normalizeWithdrawalSourceUrl(e.url);
    if (!url || ids.has(e.brandId) || slugs.has(e.slug) || urls.has(url)) invalid();
    ids.add(e.brandId); slugs.add(e.slug); urls.add(url);
    return { brandId: e.brandId, slug: e.slug, url };
  });
  entries.sort((a, b) => a.brandId < b.brandId ? -1 : a.brandId > b.brandId ? 1 : 0);
  const hash = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS withdrawal_source_imports (
      batch TEXT PRIMARY KEY, digest TEXT NOT NULL, applied_at INTEGER NOT NULL)`);
    const prior = db.prepare("SELECT digest FROM withdrawal_source_imports WHERE batch=?").get(data.batch);
    if (prior) {
      if (prior.digest !== hash) invalid();
      db.exec("COMMIT");
      return { status: "already-applied", changed: 0, unchanged: 0, total: entries.length };
    }
    const byId = db.prepare("SELECT withdrawal_url FROM brands WHERE id=? AND slug=? AND published=1 AND (publish_at IS NULL OR publish_at<=?)");
    const update = db.prepare("UPDATE brands SET withdrawal_url=? WHERE id=?");
    let changed = 0;
    for (const e of entries) {
      const brand = byId.get(e.brandId, e.slug, now);
      if (!brand) invalid();
      if (brand.withdrawal_url === e.url) continue;
      if (update.run(e.url, e.brandId).changes !== 1) invalid();
      changed++;
    }
    // Read back all expected values within the transaction before recording success.
    for (const e of entries) if (byId.get(e.brandId, e.slug, now)?.withdrawal_url !== e.url) invalid();
    db.prepare("INSERT INTO withdrawal_source_imports (batch,digest,applied_at) VALUES (?,?,?)").run(data.batch,hash,now);
    db.exec("COMMIT");
    return { status: "applied", changed, unchanged: entries.length - changed, total: entries.length };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
