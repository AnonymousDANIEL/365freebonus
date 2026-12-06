import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const fixture = mkdtempSync(path.join(tmpdir(), "withdrawal-store-"));
writeFileSync(path.join(fixture, "package.json"), '{"type":"commonjs"}');
for (const name of ["withdrawal-store", "withdrawal-worker", "withdrawal-fetch", "image-url", "sqlite"]) {
  const file = readFileSync(new URL(`../app/lib/${name}.ts`, import.meta.url), "utf8");
  writeFileSync(path.join(fixture, name + ".js"), ts.transpileModule(file, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText);
}
writeFileSync(path.join(fixture, "withdrawal-source.js"), `exports.readBrandWithdrawals = () => {};
exports.WithdrawalRegionRestrictedError = class WithdrawalRegionRestrictedError extends Error {};`);
const require = createRequire(import.meta.url);
const store = require(path.join(fixture, "withdrawal-store.js"));
test.after(() => rmSync(fixture, { recursive: true, force: true }));

const now = 1_800_000_000_000, minute = 60_000;
function database(filename = ":memory:") {
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS brands (id TEXT PRIMARY KEY,name TEXT,slug TEXT,link TEXT,
    image_url TEXT,published INTEGER DEFAULT 1,publish_at INTEGER,sort_order INTEGER DEFAULT 0);`);
  return db;
}
function add(db, id, sortOrder = 0) {
  db.prepare("INSERT INTO brands (id,name,slug,link,image_url,sort_order) VALUES(?,?,?,?,?,?)")
    .run(id, id, id.toLowerCase(), `https://${id.toLowerCase()}.example/site`, "/api/images/" + "a".repeat(32) + ".gif", sortOrder);
}
function row(key, amount = "125.00", occurredAt = null) { return { key, amount, currency: "MYR", occurredAt }; }
const feed = (db, time = now) => store.getPublicWithdrawalFeed(time, db);
const claim = (db, time = now, limit = 1) => store.claimWithdrawalSources(limit, time, db);
const finish = (db, source, outcome, time = now) => store.finishWithdrawalCheck(source, outcome, time, db);

test("only due, publicly visible brands are sampled; snapshots expose current logo and sanitized rows in source order", t => {
  const db = database(); t.after(() => db.close());
  for (const id of ["A", "B", "Draft", "Future", "Empty"]) add(db, id);
  db.exec("UPDATE brands SET published=0 WHERE id='Draft'; UPDATE brands SET link='' WHERE id='Empty'");
  db.prepare("UPDATE brands SET publish_at=? WHERE id='Future'").run(now + 100 * minute);
  const [a, b] = claim(db, now, 5);
  assert.deepEqual([a.brandId, b.brandId], ["A", "B"]); assert.deepEqual(claim(db), []);
  const privateKey = "private-source-reference";
  finish(db, b, [row("b1", "20.00"), row("b2", "25.00")]);
  finish(db, a, [row(privateKey), row(privateKey), row("a2", "12.30")], now + 2);
  const result = feed(db, now + 2);
  assert.deepEqual(result.items.map(r => [r.brandName, r.amount]), [["A", "125.00"], ["B", "20.00"], ["A", "12.30"], ["B", "25.00"]]);
  assert.ok(result.items.every(r => r.occurredAt === null && r.currency === "MYR" && r.logoUrl.endsWith(".gif")));
  assert.equal(result.checkedAt, now + 2); assert.equal(result.stale, false);
  assert.equal(JSON.stringify(result).includes(privateKey), false);
  db.exec("UPDATE brands SET name='New B', image_url='https://cdn.example/new.gif' WHERE id='B'; UPDATE brands SET image_url='javascript:alert(1)' WHERE id='A'");
  assert.equal(feed(db).items.find(r => r.brandSlug === "b").logoUrl, "https://cdn.example/new.gif");
  assert.equal(feed(db).items.find(r => r.brandSlug === "a").logoUrl, "");
});

test("failures retain last valid amounts and mark them stale; successful empty feed clears them", t => {
  const db = database(); t.after(() => db.close()); add(db, "A");
  finish(db, claim(db)[0], [row("1")]);
  finish(db, claim(db, now + minute)[0], "failed", now + minute);
  let result = feed(db, now + minute);
  assert.equal(result.items.length, 1); assert.equal(result.items[0].checkedAt, now);
  assert.equal(result.items[0].stale, true); assert.equal(result.stale, true);
  finish(db, claim(db, now + 2 * minute)[0], "unsupported", now + 2 * minute);
  assert.deepEqual(feed(db, now + 2 * minute), { items: [], checkedAt: null, stale: false });
  const due = now + 32 * minute;
  assert.deepEqual(claim(db, due - 1), []);
  finish(db, claim(db, due)[0], [], due);
  result = feed(db, due); assert.deepEqual(result, { items: [], checkedAt: due, stale: false });
  finish(db, claim(db, due + minute)[0], "failed", due + minute);
  assert.deepEqual(feed(db, due + minute), { items: [], checkedAt: due, stale: true });
});

test("explicit regional blocks remove previous withdrawals, expose only their count and latest attempt, and clear on recovery", t => {
  const db = database(); t.after(() => db.close());
  for (const id of ["A", "B", "C"]) add(db, id);
  const [a, b, c] = claim(db, now, 3);
  finish(db, a, [row("1")]); finish(db, b, "region-restricted", now + 1); finish(db, c, "unsupported", now + 2);
  const blockTime = now + minute;
  finish(db, claim(db, blockTime)[0], "region-restricted", blockTime);
  assert.deepEqual(feed(db, blockTime), { items: [], checkedAt: null, stale: false, restrictedSources: 2, lastAttemptAt: blockTime });
  db.exec("UPDATE brands SET published=0 WHERE id='B'");
  assert.equal(feed(db, blockTime).restrictedSources, 1);
  const retry = blockTime + minute;
  assert.deepEqual(claim(db, retry - 1, 3), []);
  const retryClaims = claim(db, retry, 3);
  assert.deepEqual(retryClaims.map(r => r.brandId), ["A"]);
  finish(db, retryClaims[0], "region-restricted", retry);
  const later = retry + minute;
  assert.deepEqual(claim(db, later - 1, 3), []);
  const recovered = claim(db, later, 3);
  assert.deepEqual(recovered.map(r => r.brandId), ["A"]);
  finish(db, recovered[0], [row("2")], later);
  const restored = feed(db, later);
  assert.equal(restored.items[0].brandName, "A"); assert.equal(restored.checkedAt, later);
  assert.equal("restrictedSources" in restored, false); assert.equal("lastAttemptAt" in restored, false);
});

test("schema upgrade promptly retries unverified sources once, preserving active leases and verified cadence", () => {
  const filename = path.join(fixture, "upgrade.sqlite"), db = database(filename);
  const later = now + 30 * minute;
  try {
    for (const id of ["A", "B", "C"]) add(db, id);
    db.exec(`CREATE TABLE withdrawal_sources(
      brand_id TEXT PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE, source_url TEXT NOT NULL,
      next_check_at INTEGER NOT NULL DEFAULT 0, verified_at INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0, lease TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0
    )`);
    const insert = db.prepare("INSERT INTO withdrawal_sources(brand_id,source_url,next_check_at,verified_at,lease,lease_until) SELECT id,link,?,?,?,? FROM brands WHERE id=?");
    insert.run(later, 0, "", 0, "A"); insert.run(later, 0, "existing-lease", now + minute, "B"); insert.run(later, now, "", 0, "C");
    const pending = claim(db, now, 3); assert.deepEqual(pending.map(r => r.brandId), ["A"]);
    finish(db, pending[0], "region-restricted", now);
    const active = db.prepare("SELECT lease,lease_until,next_check_at FROM withdrawal_sources WHERE brand_id='B'").get();
    assert.deepEqual({ ...active }, { lease: "existing-lease", lease_until: now + minute, next_check_at: later });
  } finally { db.close(); }
  const reopened = database(filename);
  try {
    assert.deepEqual(claim(reopened, now + minute - 1, 3), []);
    assert.deepEqual(claim(reopened, now + minute, 3).map(r => r.brandId), ["A"]);
    assert.equal(feed(reopened, now + minute).restrictedSources, 1);
    assert.equal(feed(reopened, now + minute).lastAttemptAt, now);
  } finally { reopened.close(); }
});

test("every published HTTP brand link is passed unchanged to the HTTPS-only reader; other schemes are skipped", t => {
  const db = database(); t.after(() => db.close()); add(db, "A"); add(db, "B");
  db.exec("UPDATE brands SET link='http://legacy.example/promo' WHERE id='A'; UPDATE brands SET link='ftp://unavailable.example/' WHERE id='B'");
  assert.deepEqual(claim(db, now, 2).map(r => [r.brandId, r.url]), [["A", "http://legacy.example/promo"]]);
});

test("a brand-specific source supersedes its directory link and never exposes an old source or pending result", t => {
  const db = database(); t.after(() => db.close()); add(db, "A"); add(db, "B");
  const original = "https://a.example/site", custom = "https://publisher.example/a/withdrawals";
  const sources = time => store.listAdminWithdrawalSources(time, db);
  assert.deepEqual({ ...sources(now)[0] }, { brandId: "A", brandName: "A", brandUrl: original, customUrl: null, effectiveUrl: original,
    checkedAt: null, recordCount: 0, status: "pending" });
  const [a, b] = claim(db, now, 2); finish(db, a, [row("old")]); finish(db, b, "unsupported");
  const inFlight = claim(db, now + minute)[0];
  store.saveAdminWithdrawalSource("A", custom + "#list", null, now + minute, db);
  assert.deepEqual(feed(db, now + minute).items, []);
  assert.equal(finish(db, inFlight, [row("obsolete")], now + minute), false);
  assert.equal(sources(now + minute)[0].brandUrl, original);
  assert.equal(sources(now + minute)[0].customUrl, custom);
  const queued = claim(db, now + minute)[0]; assert.equal(queued.url, custom);
  assert.equal(sources(now + minute)[0].status, "checking");
  finish(db, queued, [row("verified", "60.00")], now + minute);
  assert.deepEqual([sources(now + minute)[0].status, sources(now + minute)[0].checkedAt, sources(now + minute)[0].recordCount],
    ["ok", now + minute, 1]);
  assert.equal(feed(db, now + minute).items[0].brandSlug, "a"); assert.doesNotMatch(JSON.stringify(feed(db, now + minute)), /publisher\.example/);
  db.exec("UPDATE brands SET link='https://changed.example/' WHERE id='A'");
  assert.equal(feed(db, now + minute).items[0].amount, "60.00");
  assert.throws(() => store.saveAdminWithdrawalSource("A", null, null, now + minute, db), { status: 409 });
  store.saveAdminWithdrawalSource("A", custom, null, now + minute, db); // idempotent retry
  store.saveAdminWithdrawalSource("A", null, custom, now + minute, db);
  assert.deepEqual(feed(db, now + minute).items, []);
  assert.equal(claim(db, now + minute)[0].url, "https://changed.example/");
  assert.equal(sources(now + minute)[1].status, "unsupported");
});

test("custom source validation, visibility and brand deletion preserve source ownership", t => {
  const db = database(); t.after(() => db.close()); add(db, "A");
  const save = url => store.saveAdminWithdrawalSource("A", url, null, now, db);
  for (const bad of ["http://test.example/", "https://127.0.0.1/x", "https://user:pass@test.example/",
    "https://server.internal/", "https://[::1]/", "file:///tmp/", "https://x.example:444/", "https://x.example/line\nfeed",
    "https://x.example/" + "q".repeat(2048)]) assert.throws(() => save(bad), { status: 400 });
  const custom = "https://data.example/records?brand=a"; save(custom);
  const lease = claim(db)[0];
  db.exec("UPDATE brands SET published=0 WHERE id='A'");
  assert.deepEqual(store.listAdminWithdrawalSources(now, db), []);
  assert.throws(() => store.saveAdminWithdrawalSource("A", null, custom, now, db), { status: 404 });
  db.exec("UPDATE brands SET published=1 WHERE id='A'");
  assert.equal(finish(db, lease, [row("old")]), false);
  const pending = claim(db)[0]; assert.equal(pending.url, custom);
  db.exec("DELETE FROM brands"); add(db, "A");
  assert.equal(finish(db, pending, [row("old")]), false);
  assert.equal(claim(db)[0].url, "https://a.example/site");
});

test("a directory of 33 active brands can display each provider's five rows in fair source order", t => {
  const db = database(); t.after(() => db.close());
  for (let i = 0; i < 33; i++) add(db, `Brand${i}`, i);
  for (const current of claim(db, now, 33)) {
    finish(db, current, Array.from({ length: 5 }, (_, j) => row(String(j), String(j + 1))));
  }
  const result = feed(db);
  assert.equal(result.items.length, 165);
  for (let i = 0; i < 33; i++) {
    assert.equal(result.items[i].brandName, `Brand${i}`);
    assert.deepEqual(result.items.filter(r => r.brandName === `Brand${i}`).map(r => r.amount), ["1", "2", "3", "4", "5"]);
  }
});

test("late responses cannot overwrite a newer lease, changed link, unpublished or recreated brand", t => {
  const db = database(); t.after(() => db.close()); add(db, "A");
  const original = claim(db)[0], reclaimed = claim(db, now + 3 * minute)[0];
  assert.notEqual(original.lease, reclaimed.lease); assert.equal(finish(db, original, [row("late")], now + 3 * minute), false);
  finish(db, reclaimed, [row("new")], now + 3 * minute);
  const toOldUrl = claim(db, now + 4 * minute)[0];
  db.exec("UPDATE brands SET link='https://replacement.example' WHERE id='A'");
  assert.deepEqual(feed(db).items, []); assert.equal(finish(db, toOldUrl, [row("late")], now + 4 * minute), false);
  db.prepare("UPDATE brands SET link=? WHERE id='A'").run(original.url);
  const pending = claim(db, now + 4 * minute)[0];
  db.exec("UPDATE brands SET published=0; UPDATE brands SET published=1");
  assert.equal(finish(db, pending, [row("unpublished")], now + 4 * minute), false);
  const deleted = claim(db, now + 4 * minute)[0]; db.exec("DELETE FROM brands"); add(db, "A");
  assert.equal(finish(db, deleted, [row("old-brand")], now + 4 * minute), false);
});

test("separate workers share durable leases and recover the same snapshot after restarting", () => {
  const filename = path.join(fixture, "restarted.sqlite");
  const first = database(filename), peer = database(filename);
  try {
    add(first, "A");
    const pending = claim(first)[0];
    assert.deepEqual(claim(peer), []);
    assert.equal(finish(first, pending, [row("trusted")]), true);
    assert.equal(feed(peer).items.length, 1);
  } finally { first.close(); peer.close(); }
  const reopened = database(filename);
  try {
    assert.equal(feed(reopened).items[0].amount, "125.00");
    assert.deepEqual(claim(reopened, now + minute - 1), []);
    assert.equal(claim(reopened, now + minute).length, 1);
  } finally { reopened.close(); }
});

test("invalid or conflicting source responses are atomic, preserved longer on failure, and eventually disappear", t => {
  const db = database(); t.after(() => db.close()); add(db, "A");
  finish(db, claim(db)[0], [row("trusted")]); const pending = claim(db, now + minute)[0];
  for (const invalid of [[row("one", "0.00")], [row("one", "RM 12")], [row("one", "2", now + 10 * minute)],
    [row("same", "2"), row("same", "9")], Array.from({ length: 501 }, (_, n) => row(String(n)))]) {
    assert.throws(() => finish(db, pending, invalid, now + minute));
    assert.equal(feed(db).items[0].amount, "125.00");
  }
  finish(db, pending, "failed", now + minute);
  const result = feed(db, now + 1_441 * minute);
  assert.equal(result.items.length, 0); assert.equal(result.stale, true);
});

test("rechecking an unchanged undated withdrawal never invents a newer event time", t => {
  const db = database(); t.after(() => db.close()); add(db, "A");
  finish(db, claim(db)[0], [row("unchanged")]);
  const later = now + 1_441 * minute;
  finish(db, claim(db, later)[0], [row("unchanged"), row("historical", "3.00", now), row("newly-seen", "4.20")], later);
  const result = feed(db, later);
  assert.deepEqual(result.items.map(r => [r.amount, r.occurredAt, r.checkedAt]), [["4.20", null, later]]);
});

test("one worker continues serving other brands when a source is slow or fails and respects the concurrency limit", async t => {
  const source = require(path.join(fixture, "withdrawal-source.js"));
  const worker = require(path.join(fixture, "withdrawal-worker.js"));
  const db = database(); t.after(() => db.close());
  t.after(() => { delete globalThis.brandWithdrawalWorkerStarted; });
  for (const name of ["A", "B", "C", "D"]) add(db, name);
  db.exec("UPDATE brands SET link='https://a.example/RF363626975' WHERE id='A'");
  const originalClaim = store.claimWithdrawalSources, originalFinish = store.finishWithdrawalCheck;
  t.mock.method(store, "claimWithdrawalSources", n => originalClaim(n, now, db));
  t.mock.method(store, "finishWithdrawalCheck", (claim, result) => originalFinish(claim, result, now, db));
  let interval;
  const timers = t.mock.method(globalThis, "setInterval", callback => {
    interval = callback;
    return { unref() {} };
  });
  const pending = new Map();
  const reads = t.mock.method(source, "readBrandWithdrawals", url => new Promise((resolve, reject) => {
    pending.set(url, { resolve, reject });
  }));
  function sourceUrl(id) { return `https://${id}.example/site`; }
  async function settle() {
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
  }
  worker.startWithdrawalWorker(); worker.startWithdrawalWorker(); interval();
  assert.equal(timers.mock.callCount(), 1);
  assert.equal(reads.mock.callCount(), 2);
  pending.get(sourceUrl("b")).reject(new Error("timeout"));
  await settle();
  assert.equal(reads.mock.callCount(), 3);
  pending.get(sourceUrl("c")).resolve([row("c")]);
  await settle();
  assert.equal(reads.mock.callCount(), 4);
  assert.deepEqual(feed(db).items.map(r => r.brandName), ["C"]);
  assert.equal(pending.has("https://a.example/RF363626975"), false);
  pending.get("https://a.example/").reject(new source.WithdrawalRegionRestrictedError());
  pending.get(sourceUrl("d")).resolve([]);
  await settle();
  assert.equal(feed(db).restrictedSources, 1);
  interval(); assert.equal(reads.mock.callCount(), 4);
});

test("RF referral is homepage-only for automatic checks; explicit identical sources revoke old claims", t => {
  const db = database(); t.after(() => db.close()); add(db, "A");
  const referral = "https://brand.example/rF363626975/?tracking=abc", root = "https://brand.example/";
  db.prepare("UPDATE brands SET link=? WHERE id='A'").run(referral);
  const admin = () => store.listAdminWithdrawalSources(now, db)[0];
  assert.deepEqual([admin().brandUrl, admin().effectiveUrl, admin().customUrl], [referral, root, null]);
  const [first] = claim(db);
  assert.deepEqual([first.url, first.fetchUrl], [referral, root]);
  store.saveAdminWithdrawalSource("A", referral, null, now, db);
  assert.equal(finish(db, first, [row("from home")]), false);
  assert.equal(admin().effectiveUrl, referral);
  const [second] = claim(db);
  assert.deepEqual([second.url, second.fetchUrl], [referral, referral]);
  finish(db, second, [row("from explicit page")]);
  const [late] = claim(db, now + minute);
  store.saveAdminWithdrawalSource("A", null, referral, now + minute, db);
  assert.equal(finish(db, late, [row("late")], now + minute), false);
  assert.equal(feed(db, now + minute).items.length, 0);
  assert.equal(claim(db, now + minute)[0].fetchUrl, root);
  assert.equal(admin().brandUrl, referral);
});

test("tenant pages, non-RF paths and query-only referrals stay on the configured document", t => {
  const db = database(); t.after(() => db.close()); add(db, "A");
  for (const extra of ["/merchant/RF123", "/RF123/tenant", "/RF12X", "/?code=RF123", "/tenant/../RF123"]) {
    const link = "https://tenant.example" + extra;
    db.prepare("UPDATE brands SET link=? WHERE id='A'").run(link);
    assert.equal(store.listAdminWithdrawalSources(now, db)[0].effectiveUrl, link);
    assert.equal(claim(db)[0].fetchUrl, link);
  }
});

test("rollout immediately rechecks old RF snapshots once and preserves unrelated and custom sources", () => {
  const file = path.join(fixture, "referral-upgrade.sqlite"), old = database(file);
  const referral = "https://brand.example/RF12345";
  try {
    for (const id of ["A","B","C"]) add(old, id);
    old.prepare("UPDATE brands SET link=? WHERE id IN ('A','C')").run(referral);
    store.saveAdminWithdrawalSource("C", referral, null, now, old);
    for (const src of claim(old, now, 3)) finish(old, src, src.brandId === "A" ? "region-restricted" : [row(src.brandId)], now);
    // Simulate the deployed older schema and durable results on the raw referral.
    old.exec("DROP TRIGGER withdrawal_reset_brand_source_v2");
    assert.equal(feed(old).restrictedSources, 1);
  } finally { old.close(); }
  const next = database(file);
  try {
    const [a, ...rest] = claim(next);
    assert.equal(a.fetchUrl, "https://brand.example/"); assert.deepEqual(rest, []);
    assert.deepEqual(feed(next).items.map(x => x.brandName), ["B", "C"]);
    assert.equal(store.listAdminWithdrawalSources(now, next).find(x => x.brandId === "C").effectiveUrl, referral);
    finish(next, a, "region-restricted", now);
  } finally { next.close(); }
  const again = database(file);
  try {
    assert.deepEqual(claim(again), []); assert.equal(feed(again).restrictedSources, 1);
  } finally { again.close(); }
});

test("startup shortens old regional retries without renewing leases or changing unrelated checks", () => {
  const filename = path.join(fixture, "restricted-minute-retry.sqlite");
  const before = database(filename), rollout = now + 10 * minute;
  const fresh = rollout - 10_000, heldUntil = rollout + 2 * minute;
  try {
    for (const id of ["overdue", "fresh", "active", "unsupported", "healthy"]) add(before, id);
    for (const source of claim(before, now, 5)) {
      finish(before, source, source.brandId === "healthy" ? [row("published")] :
        source.brandId === "unsupported" ? "unsupported" : "region-restricted", now);
    }
    // The old release stored a thirty-minute wait after each regional denial.
    const legacy = before.prepare(`UPDATE withdrawal_sources SET last_checked_at=?,region_restricted_at=?,next_check_at=?,
      lease=?,lease_until=? WHERE brand_id=?`);
    legacy.run(now, now, now + 30 * minute, "", 0, "overdue");
    legacy.run(fresh, fresh, fresh + 30 * minute, "", 0, "fresh");
    legacy.run(now, now, now + 30 * minute, "existing-lease", heldUntil, "active");
    assert.equal(feed(before).items[0].brandName, "healthy");
  } finally { before.close(); }
  const next = database(filename);
  try {
    const after = feed(next, rollout);
    assert.equal(after.restrictedSources, 3); assert.equal(after.lastAttemptAt, fresh);
    assert.equal(after.items[0].brandName, "healthy");
    const schedule = id => next.prepare("SELECT next_check_at FROM withdrawal_sources WHERE brand_id=?").get(id).next_check_at;
    assert.equal(schedule("healthy"), now + minute);
    assert.equal(schedule("unsupported"), now + 30 * minute);
    assert.equal(schedule("fresh"), fresh + minute);
    const active = next.prepare("SELECT lease,lease_until FROM withdrawal_sources WHERE brand_id='active'").get();
    assert.deepEqual({ ...active }, { lease: "existing-lease", lease_until: heldUntil });
    assert.deepEqual(claim(next, rollout, 5).map(s => s.brandId).sort(), ["healthy", "overdue"]);
    assert.deepEqual(claim(next, fresh + minute - 1, 5), []);
    assert.deepEqual(claim(next, fresh + minute, 5).map(s => s.brandId), ["fresh"]);
  } finally { next.close(); }
});
