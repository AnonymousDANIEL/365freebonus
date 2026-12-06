import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { registerHooks } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith("./") && !path.extname(specifier) && context.parentURL?.includes("/app/lib/")) {
    return next(specifier + ".ts", context);
  }
  return next(specifier, context);
} });
const { applyWithdrawalSourceImport: apply } = await import("../app/lib/withdrawal-source-import.ts");

const entries = Array.from({ length: 33 }, (_, index) => {
  const n = String(index).padStart(2, "0");
  return { brandId: "brand-" + n, slug: "demo-" + n, url: "https://provider-" + n + ".example/" };
});
const batch = "2026-12-06-domain-fixture";
function manifest(rows = entries, key = batch) {
  return JSON.stringify({ batch: key, entries: rows });
}
function fixture(db, selected = entries) {
  db.exec(`CREATE TABLE brands (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    link TEXT NOT NULL, withdrawal_url TEXT, published INTEGER NOT NULL DEFAULT 1, publish_at INTEGER);
    CREATE TABLE changes (brand_id TEXT);
    CREATE TRIGGER watched AFTER UPDATE OF withdrawal_url ON brands BEGIN INSERT INTO changes VALUES (NEW.id); END;`);
  const add = db.prepare("INSERT INTO brands (id, slug, name, link, withdrawal_url) VALUES (?, ?, ?, ?, ?)");
  for (const [index, { brandId, slug, url }] of selected.entries()) {
    add.run(brandId, slug, "Fixture brand " + index, "https://visitors.example/" + slug + "/RF500", index < 3 ? url : null);
  }
  add.run("not-requested", "not-requested", "Unrelated brand", "https://unrelated.example/", "https://other-source.example/");
}
const state = db => db.prepare("SELECT id, link, withdrawal_url FROM brands ORDER BY id").all().map(v => ({ ...v }));
const changed = db => db.prepare("SELECT brand_id FROM changes ORDER BY brand_id").all().map(v => v.brand_id);

test("applies exactly the 33 independently approved URLs, leaving correct settings and all visitor links untouched", t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close()); fixture(db);
  const before = state(db);
  assert.deepEqual(apply(db, manifest()), { status: "applied", changed: 30, unchanged: 3, total: 33 });
  assert.deepEqual(changed(db), entries.slice(3).map(v => v.brandId));
  assert.deepEqual(state(db).map(x => [x.id, x.link]), before.map(x => [x.id, x.link]));
  const saved = new Map(state(db).map(row => [row.id, row.withdrawal_url]));
  for (const row of entries) assert.equal(saved.get(row.brandId), row.url);
  assert.equal(saved.get("not-requested"), "https://other-source.example/");
});

test("a restart cannot restore removed or edited entries, and a reused batch cannot change its original request", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "withdrawal-import-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "data.sqlite"), rows = entries.slice(0, 5);
  {
    const db = new DatabaseSync(file);
    try {
      fixture(db, rows);
      assert.equal(apply(db, manifest(rows)).status, "applied");
      db.prepare("UPDATE brands SET withdrawal_url=? WHERE id=?").run(null, rows[0].brandId);
      db.prepare("UPDATE brands SET withdrawal_url=? WHERE id=?").run("https://admin-change.example/", rows[1].brandId);
    } finally { db.close(); }
  }
  const db = new DatabaseSync(file); t.after(() => db.close());
  const before = state(db), writes = changed(db);
  assert.equal(apply(db, manifest(rows)).status, "already-applied");
  assert.deepEqual(state(db), before); assert.deepEqual(changed(db), writes);
  assert.throws(() => apply(db, manifest([{ ...rows[0], url: "https://different.example/" }, ...rows.slice(1)])));
  assert.deepEqual(state(db), before); assert.deepEqual(changed(db), writes);
});

test("a missing or mismatched, unpublished or future brand rolls back the entire batch and does not consume the receipt", () => {
  for (const reason of ["unknown", "wrong-slug", "unpublished", "future"]) {
    const db = new DatabaseSync(":memory:");
    try {
      fixture(db);
      const x = entries[5], valid = [entries[4], x];
      const mutation = { ...x };
      if (reason === "unknown") mutation.brandId = "missing-id";
      if (reason === "wrong-slug") mutation.slug = "incorrect-slug";
      if (reason === "unpublished") db.prepare("UPDATE brands SET published=0 WHERE id=?").run(x.brandId);
      if (reason === "future") db.prepare("UPDATE brands SET publish_at=? WHERE id=?").run(Date.now() + 86_400_000, x.brandId);
      const before = state(db);
      assert.throws(() => apply(db, manifest([valid[0], mutation])), reason);
      assert.deepEqual(state(db), before, reason); assert.deepEqual(changed(db), [], reason);
      db.prepare("UPDATE brands SET published=1, publish_at=NULL WHERE id=?").run(x.brandId);
      assert.equal(apply(db, manifest(valid)).status, "applied", reason);
    } finally { db.close(); }
  }
});

test("refuses ambiguous mappings and non-public or non-HTTPS sources", t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close()); fixture(db);
  const [a, b] = entries.slice(3, 5);
  for (const wrong of [
    { ...b, brandId: a.brandId }, { ...b, slug: a.slug }, { ...b, url: a.url },
    { ...b, url: "http://unencrypted.example/" }, { ...b, url: "https://127.0.0.1/" },
    { ...b, url: "https://user:pass@provider.example/" },
  ]) {
    assert.throws(() => apply(db, manifest([a, wrong])));
  }
  assert.deepEqual(changed(db), []);
});

test("database write failure cannot leave a partially imported batch", t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close()); fixture(db);
  const rows = entries.slice(3, 6);
  db.exec(`CREATE TRIGGER reject_second BEFORE UPDATE OF withdrawal_url ON brands WHEN NEW.id='brand-04'
    BEGIN SELECT RAISE(ABORT,'simulated storage failure'); END;`);
  const before = state(db);
  assert.throws(() => apply(db, manifest(rows)));
  assert.deepEqual(state(db), before); assert.deepEqual(changed(db), []);
  db.exec("DROP TRIGGER reject_second");
  assert.equal(apply(db, manifest(rows)).status, "applied");
  assert.deepEqual(changed(db), rows.map(x => x.brandId));
});
