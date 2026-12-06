import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const fixture = mkdtempSync(path.join(tmpdir(), "withdrawal-store-"));
writeFileSync(path.join(fixture, "package.json"), '{"type":"commonjs"}');
for (const name of ["withdrawal-store", "withdrawal-events", "withdrawal-parser", "withdrawal-worker", "withdrawal-fetch", "image-url", "sqlite"]) {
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
    image_url TEXT,withdrawal_url TEXT,published INTEGER DEFAULT 1,publish_at INTEGER,sort_order INTEGER DEFAULT 0);`);
  return db;
}
function add(db, id, sortOrder = 0, withdrawalUrl = `https://${id.toLowerCase()}.example/withdrawals`) {
  db.prepare("INSERT INTO brands (id,name,slug,link,image_url,sort_order,withdrawal_url) VALUES(?,?,?,?,?,?,?)")
    .run(id, id, id.toLowerCase(), `https://${id.toLowerCase()}.example/site`, "/api/images/" + "a".repeat(32) + ".gif", sortOrder, withdrawalUrl);
}
function row(key, amount = "125.00", occurredAt = null) { return { key, amount, currency: "MYR", occurredAt }; }
function expectedAdminRow(source, { key, amount, currency, occurredAt, game = null }) {
  const id = createHash("sha256").update(JSON.stringify([source.brandId, source.url, key])).digest("hex");
  return { id, amount, currency, occurredAt, game };
}
const feed = (db, time = now) => store.getPublicWithdrawalFeed(time, db);
const claim = (db, time = now, limit = 1) => store.claimWithdrawalSources(limit, time, db);
const finish = (db, source, outcome, time = now) => store.finishWithdrawalCheck(source, outcome, time, db);

test("only due, publicly visible brands are sampled; snapshots expose current logo and sanitized rows in source order", t => {
  const db = database(); t.after(() => db.close());
  for (const id of ["A", "B", "Draft", "Future", "Empty"]) add(db, id);
  db.exec("UPDATE brands SET published=0 WHERE id='Draft'; UPDATE brands SET withdrawal_url=NULL WHERE id='Empty'");
  db.prepare("UPDATE brands SET publish_at=? WHERE id='Future'").run(now + 100 * minute);
  const [a, b] = claim(db, now, 5);
  assert.deepEqual([a.brandId, b.brandId], ["A", "B"]); assert.deepEqual(claim(db), []);
  const privateKey = "private-source-reference";
  finish(db, b, [row("b1", "20.00"), row("b2", "25.00")]);
  finish(db, a, [row(privateKey), row(privateKey), row("a2", "12.30")], now + 2);
  const result = feed(db, now + 2);
  assert.deepEqual(result.items.map(r => [r.brandName, r.amount]), [["A", "125.00"], ["A", "12.30"], ["B", "20.00"], ["B", "25.00"]]);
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
    const insert = db.prepare("INSERT INTO withdrawal_sources(brand_id,source_url,next_check_at,verified_at,lease,lease_until) SELECT id,withdrawal_url,?,?,?,? FROM brands WHERE id=?");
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

test("a public brand link never schedules any read without an independent withdrawal URL", t => {
  const db = database(); t.after(() => db.close());
  for (const [i, link] of ["https://brand.example/", "https://brand.example/RF1234", "https://brand.example/withdrawals", "http://brand.example/promo"].entries()) {
    const id = "B" + i; add(db, id, 0, null);
    db.prepare("UPDATE brands SET link=? WHERE id=?").run(link, id);
  }
  assert.deepEqual(claim(db, now, 10), []);
  for (const source of store.listAdminWithdrawalSources(now, db)) {
    assert.equal(source.customUrl, null); assert.equal(source.effectiveUrl, null);
    assert.equal(source.status, "unconfigured"); assert.equal(source.nextCheckAt, null);
    assert.equal(source.checkedAt, null); assert.equal(source.verifiedAt, null);
    assert.deepEqual(source.recentRecords, []);
  }
});

test("withdrawal source coverage contains counts only and includes only currently published brands", t => {
  const db = database(); t.after(() => db.close());
  for (const id of ["Configured", "ExplicitSame", "Blank", "Draft", "Future"]) add(db, id);
  db.exec("UPDATE brands SET withdrawal_url=link WHERE id='ExplicitSame'; UPDATE brands SET withdrawal_url=NULL WHERE id='Blank'; UPDATE brands SET published=0 WHERE id='Draft'");
  db.prepare("UPDATE brands SET publish_at=? WHERE id='Future'").run(now + minute);
  assert.deepEqual({ ...store.getWithdrawalSourceCoverage(now, db) }, { configured: 2, published: 3 });
  assert.deepEqual({ ...store.getWithdrawalSourceCoverage(now + minute, db) }, { configured: 3, published: 4 });
});

test("source and brand changes are independent: reconfiguration rejects old work, clearing stops checks", t => {
  const db = database(); t.after(() => db.close()); add(db, "A"); add(db, "B");
  const brand = "https://a.example/site", original = "https://a.example/withdrawals", custom = "https://publisher.example/a/withdrawals";
  const sources = time => store.listAdminWithdrawalSources(time, db);
  assert.deepEqual({ ...sources(now)[0] }, { brandId: "A", brandName: "A", brandUrl: brand, customUrl: original, effectiveUrl: original,
    checkedAt: null, verifiedAt: null, nextCheckAt: null, recentRecords: [], recordCount: 0, status: "pending" });
  const [a, b] = claim(db, now, 2); finish(db, a, [row("old")]); finish(db, b, "unsupported");
  const inFlight = claim(db, now + minute)[0];
  store.saveAdminWithdrawalSource("A", custom + "#list", original, now + minute, db);
  assert.deepEqual(feed(db, now + minute).items, []);
  assert.equal(finish(db, inFlight, [row("obsolete")], now + minute), false);
  assert.equal(sources(now + minute)[0].brandUrl, brand);
  assert.equal(sources(now + minute)[0].customUrl, custom);
  const queued = claim(db, now + minute)[0]; assert.equal(queued.url, custom);
  assert.equal(sources(now + minute)[0].status, "checking");
  db.exec("UPDATE brands SET link='https://changed.example/' WHERE id='A'");
  assert.equal(finish(db, queued, [row("verified", "60.00")], now + minute), true);
  const inspected = sources(now + minute)[0];
  assert.deepEqual([inspected.status, inspected.checkedAt, inspected.verifiedAt, inspected.nextCheckAt, inspected.recordCount],
    ["ok", now + minute, now + minute, now + minute + 10_000, 1]);
  assert.deepEqual(inspected.recentRecords, [expectedAdminRow(queued, row("verified", "60.00"))]);
  assert.equal(feed(db, now + minute).items[0].brandSlug, "a"); assert.doesNotMatch(JSON.stringify(feed(db, now + minute)), /publisher\.example/);
  db.exec("UPDATE brands SET link='https://changed-again.example/' WHERE id='A'");
  assert.equal(feed(db, now + minute).items[0].amount, "60.00");
  assert.deepEqual(claim(db, now + minute + 10_000 - 1), []);
  assert.throws(() => store.saveAdminWithdrawalSource("A", null, original, now + minute, db), { status: 409 });
  store.saveAdminWithdrawalSource("A", custom, original, now + minute, db); // idempotent retry
  const stale = claim(db, now + 2 * minute)[0];
  store.saveAdminWithdrawalSource("A", null, custom, now + 2 * minute, db);
  assert.equal(finish(db, stale, [row("stale")], now + 2 * minute), false);
  assert.deepEqual(feed(db, now + 2 * minute).items, []);
  assert.deepEqual(claim(db, now + 3 * minute), []);
  assert.equal(sources(now + 3 * minute)[0].brandUrl, "https://changed-again.example/");
  assert.equal(sources(now + 3 * minute)[0].status, "unconfigured");
  assert.equal(sources(now + 3 * minute)[1].status, "unsupported");
});

test("custom source validation, visibility and brand deletion preserve source ownership", t => {
  const db = database(); t.after(() => db.close()); add(db, "A");
  db.exec("UPDATE brands SET withdrawal_url=NULL WHERE id='A'");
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
  db.exec("DELETE FROM brands"); add(db, "A", 0, null);
  assert.equal(finish(db, pending, [row("old")]), false);
  assert.deepEqual(claim(db), []);
});

test("a directory of 33 active brands orders simultaneous discoveries by check completion and source order", t => {
  const db = database(); t.after(() => db.close());
  for (let i = 0; i < 33; i++) add(db, `Brand${i}`, i);
  for (const current of claim(db, now, 33)) {
    finish(db, current, Array.from({ length: 5 }, (_, j) => row(String(j), String(j + 1))));
  }
  const result = feed(db);
  assert.equal(result.items.length, 165);
  for (let i = 0; i < 33; i++) {
    assert.equal(result.items[i*5].brandName, `Brand${32-i}`);
    assert.deepEqual(result.items.filter(r => r.brandName === `Brand${i}`).map(r => r.amount), ["1", "2", "3", "4", "5"]);
  }
});

test("new withdrawals lead globally by discovery, while source reranking, refreshes and a brand's sort_order cannot move old ones", t => {
  const db = database(); t.after(() => db.close()); add(db, "A", 99); add(db, "B", 0);
  const [b, a] = claim(db, now, 2);
  const item = (key, amt, game, stamp) => ({ ...row(key, amt, stamp), game });
  const a1 = item("a1", "11.00", "TWOJ2", now - 10 * minute), a2 = item("a2", "12.00", "JILI", now);
  const b1 = item("b1", "21.00", "META2", null), b2 = item("b2", "22.00", "VERTEX2", null);
  finish(db, a, [a1,a2], now); finish(db, b, [b1,b2], now);
  const original = feed(db).items;
  assert.deepEqual(original.map(r => r.game), ["META2", "VERTEX2", "TWOJ2", "JILI"]);
  const later = now + 5 * minute, claims = claim(db, later, 2);
  const src = name => claims.find(c => c.brandId === name);
  finish(db, src("B"), [b2,item("b3", "23.00", "LUCKY365", now - 3 * minute)], later);
  finish(db, src("A"), [a2,item("a3", "13.00", "ACEWIN", now - 5 * minute),a1], later);
  db.exec("UPDATE brands SET sort_order=200 WHERE id='B'");
  const next = feed(db, later);
  assert.deepEqual(next.items.map(r => r.game), ["ACEWIN","LUCKY365","META2","VERTEX2","TWOJ2","JILI"]);
  assert.deepEqual(next.items.slice(2).map(r => r.id), original.map(r => r.id));
  assert.equal(next.items[2].checkedAt, now); // It left the source's small widget.
  assert.equal(next.items[3].checkedAt, later);
  assert.equal(next.stale, false); assert.ok(next.items.every(r => !r.stale));
  const preview = store.listAdminWithdrawalSources(later, db).find(s => s.brandId === "B");
  assert.equal(preview.recordCount, 3);
  const byBrand = next.items.filter(r => r.brandName === "B");
  assert.deepEqual(preview.recentRecords.map(r => r.id), byBrand.map(r => r.id));
  assert.deepEqual(preview.recentRecords.map(r => r.game), ["LUCKY365","META2","VERTEX2"]);
  assert.deepEqual(store.getAdminWithdrawalRecords("B",later,db).records, preview.recentRecords);
  const again = later + minute;
  for (const c of claim(db,again,2)) finish(db,c,c.brandId === "B" ? [b1,b2] : [a2,a1],again);
  assert.deepEqual(feed(db,again).items.map(r => r.id), next.items.map(r => r.id));
  assert.deepEqual(store.getAdminWithdrawalRecords("B",again,db).records, preview.recentRecords);
});

test("rolling history is bounded, is redacted on read, and an empty or restricted source revokes its older rows", t => {
  const db = database(); t.after(() => db.close()); add(db,"A"); add(db,"B");
  const set = (n, count) => Array.from({length:count}, (_,i) => ({...row(String(n+i), (n+i)+".00"),game:"MEMBER private ID"}));
  const [a,b] = claim(db,now,2); finish(db,a,set(1,100)); finish(db,b,[{...row("1"),game:"https://malicious.invalid"}]);
  const later = now+minute;
  for(const c of claim(db,later,2)) finish(db,c,c.brandId === "A" ? set(101,3) : [{...row("2"),game:"JILI"}],later);
  const result = feed(db,later); assert.equal(result.items.length,102);
  assert.deepEqual(result.items.filter(r=>r.game).map(r=>r.game),["JILI"]);
  assert.doesNotMatch(JSON.stringify(result), /private ID|malicious|legacyKey|first_seen_at|arrival_order/i);
  const kept=result.items.filter(r=>r.brandName==="A");
  assert.equal(kept.length,100); assert.deepEqual(kept.slice(0,4).map(r=>r.amount),["101.00","102.00","103.00","1.00"]);
  for(const c of claim(db,later+minute,2)) finish(db,c,c.brandId==="A"?[]:"region-restricted",later+minute);
  assert.deepEqual(feed(db,later+minute).items,[]);
  for (const source of store.listAdminWithdrawalSources(later+minute, db)) {
    assert.equal(source.recordCount, 0);
    assert.deepEqual(source.recentRecords, []);
    assert.deepEqual(store.getAdminWithdrawalRecords(source.brandId,later+minute,db).records, []);
  }
});

test("old source snapshots migrate in place; game enrichment preserves first observation and leaves ambiguous no-reference amounts distinct", () => {
  const filename = path.join(fixture,"game-upgrade.sqlite");
  const old = database(filename);
  const opaque = text => createHash("sha256").update(text).digest("hex");
  const valueKey = amount => opaque(JSON.stringify(["public-withdrawal","values","MYR",amount,null]));
  const past = valueKey("125.00"), amb = valueKey("10.00");
  let before;
  try {
    add(old,"A");
    finish(old,claim(old)[0],[row(past),row(amb,"10.00"),row("explicit","11.00")]);
    before = feed(old).items.map(r=>r.id);
    old.exec(`DROP INDEX withdrawal_records_arrival; ALTER TABLE withdrawal_records DROP COLUMN game;
      ALTER TABLE withdrawal_records DROP COLUMN arrival_order; ALTER TABLE withdrawal_records DROP COLUMN last_seen_at`);
  } finally {old.close();}
  const db=database(filename);
  try {
    let result=feed(db); assert.deepEqual(result.items.map(r=>r.id),before);
    assert.ok(result.items.every(r=>r.game===null && r.checkedAt===now));
    const matched={ ...row(opaque("past+JILI")), game:"JILI", legacyKey:past };
    const left={ ...row(opaque("amb+META2"),"10.00"),game:"META2",legacyKey:amb };
    const right={...row(opaque("amb+TWOJ2"),"10.00"),game:"TWOJ2",legacyKey:amb };
    finish(db,claim(db,now+minute)[0],[right,left,matched,{...row("explicit","11.00"),game:"918KISS"}],now+minute);
    result=feed(db,now+minute);
    assert.deepEqual(result.items.map(r=>r.game), ["TWOJ2","META2","JILI","918KISS"]);
    assert.deepEqual(result.items.slice(2).map(r=>r.id),[before[0],before[2]]);
    assert.ok(!result.items.some(r=>r.id===before[1]));
    const stable = result.items.map(r=>r.id);
    finish(db,claim(db,now+2*minute)[0],[left,matched,right],now+2*minute);
    assert.deepEqual(feed(db,now+2*minute).items.map(r=>r.id),stable);
    // Later the same amount alone belongs to another game, with no transaction ID at this source.
    finish(db,claim(db,now+3*minute)[0],[{...matched,key:opaque("past+ACEWIN"),game:"ACEWIN"}],now+3*minute);
    const after = feed(db,now+3*minute).items; assert.equal(after[0].game,"ACEWIN");
    assert.deepEqual(after.slice(1).map(r=>r.id),stable);
    const unlabelled = row(past);
    finish(db,claim(db,now+4*minute)[0],[unlabelled,matched],now+4*minute);
    const mixed=feed(db,now+4*minute).items;
    assert.deepEqual(mixed.map(r=>r.game),[null,"ACEWIN","TWOJ2","META2","JILI","918KISS"]);
    assert.equal(mixed.filter(r=>r.game==="JILI")[0].id,before[0]);
    finish(db,claim(db,now+5*minute)[0],[matched,unlabelled],now+5*minute);
    assert.deepEqual(feed(db,now+5*minute).items.map(r=>r.id),mixed.map(r=>r.id));
  } finally {db.close();}
});

test("late responses cannot overwrite a newer lease, changed withdrawal source, unpublished or recreated brand", t => {
  const db = database(); t.after(() => db.close()); add(db, "A");
  const original = claim(db)[0], reclaimed = claim(db, now + 3 * minute)[0];
  assert.notEqual(original.lease, reclaimed.lease); assert.equal(finish(db, original, [row("late")], now + 3 * minute), false);
  finish(db, reclaimed, [row("new")], now + 3 * minute);
  const toOldUrl = claim(db, now + 4 * minute)[0];
  db.exec("UPDATE brands SET withdrawal_url='https://replacement.example/' WHERE id='A'");
  assert.deepEqual(feed(db).items, []); assert.equal(finish(db, toOldUrl, [row("late")], now + 4 * minute), false);
  db.prepare("UPDATE brands SET withdrawal_url=? WHERE id='A'").run(original.url);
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
    assert.deepEqual(claim(reopened, now + 9_999), []);
    assert.equal(claim(reopened, now + 10_000).length, 1);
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
  const originalCoverage = store.getWithdrawalSourceCoverage;
  t.mock.method(store, "publishElapsedWithdrawalChanges", () => {});
  const coverage = t.mock.method(store, "getWithdrawalSourceCoverage", () => originalCoverage(now, db));
  const info = t.mock.method(console, "info", () => {});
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
  function sourceUrl(id) { return `https://${id}.example/withdrawals`; }
  async function settle() {
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
  }
  worker.startWithdrawalWorker(); worker.startWithdrawalWorker(); interval();
  assert.equal(timers.mock.callCount(), 1);
  assert.equal(coverage.mock.callCount(), 1);
  assert.deepEqual(info.mock.calls.map(c => c.arguments), [["Withdrawal sources configured", 4, "of", 4, "published brands"]]);
  assert.equal(reads.mock.callCount(), 2);
  pending.get(sourceUrl("b")).reject(new Error("timeout"));
  await settle();
  assert.equal(reads.mock.callCount(), 3);
  pending.get(sourceUrl("c")).resolve([row("c")]);
  await settle();
  assert.equal(reads.mock.callCount(), 4);
  assert.deepEqual(feed(db).items.map(r => r.brandName), ["C"]);
  assert.equal(pending.has("https://a.example/RF363626975"), false);
  assert.equal(pending.has("https://a.example/"), false);
  pending.get(sourceUrl("a")).reject(new source.WithdrawalRegionRestrictedError());
  pending.get(sourceUrl("d")).resolve([]);
  await settle();
  assert.equal(feed(db).restrictedSources, 1);
  interval(); assert.equal(reads.mock.callCount(), 4);
});

test("explicit sources may use the same URL as the brand, and removal never restarts using the brand URL", t => {
  const db = database(); t.after(() => db.close()); add(db, "A", 0, null);
  const referral = "https://brand.example/rF363626975/?tracking=abc";
  db.prepare("UPDATE brands SET link=? WHERE id='A'").run(referral);
  assert.deepEqual(claim(db), []);
  store.saveAdminWithdrawalSource("A", referral, null, now, db);
  const [first] = claim(db);
  assert.equal(first.url, referral);
  finish(db, first, [row("ok", "91.00")]);
  assert.equal(feed(db).items.length, 1);
  store.saveAdminWithdrawalSource("A", null, referral, now, db);
  assert.equal(feed(db).items.length, 0); assert.deepEqual(claim(db, now + 31 * minute), []);
  const [admin] = store.listAdminWithdrawalSources(now, db);
  assert.equal(admin.brandUrl, referral); assert.equal(admin.effectiveUrl, null);
});

test("rollout invalidates inherited snapshots and leases but preserves manually configured sources, including exact brand links", () => {
  const file = path.join(fixture, "independent-source-upgrade.sqlite"), old = database(file);
  const same = "https://brand.example/RF12345";
  let oldClaim, keptClaim;
  try {
    for (const id of ["Inherited", "InheritedLease", "Custom", "ExplicitSame", "ExplicitLease"]) add(old, id);
    old.prepare("UPDATE brands SET link=withdrawal_url WHERE id='InheritedLease'").run();
    old.prepare("UPDATE brands SET link=?,withdrawal_url=? WHERE id IN ('Inherited','ExplicitSame')").run(same, same);
    for (let batch; (batch = claim(old, now, 8)).length;) for (const src of batch) {
      if (src.brandId === "InheritedLease") oldClaim = src;
      else if (src.brandId === "ExplicitLease") keptClaim = src;
      else finish(old, src, [row(src.brandId)], now);
    }
    old.exec(`DROP TRIGGER withdrawal_reset_explicit_source_v3;
      UPDATE brands SET withdrawal_url=NULL WHERE id IN ('Inherited','InheritedLease');
      CREATE TRIGGER withdrawal_reset_brand_source_v2 AFTER UPDATE OF link ON brands
        BEGIN DELETE FROM withdrawal_sources WHERE brand_id=OLD.id; END;`);
    assert.equal(old.prepare("SELECT COUNT(*) n FROM withdrawal_records WHERE brand_id='Inherited'").get().n, 1);
  } finally { old.close(); }
  const next = database(file);
  try {
    assert.deepEqual(feed(next).items.map(x => x.brandName).sort(), ["Custom","ExplicitSame"]);
    assert.deepEqual(claim(next, now, 8), []);
    assert.equal(next.prepare("SELECT COUNT(*) n FROM withdrawal_sources WHERE brand_id LIKE 'Inherited%'").get().n, 0);
    assert.equal(next.prepare("SELECT COUNT(*) n FROM withdrawal_records WHERE brand_id='Inherited'").get().n, 0);
    assert.equal(finish(next, oldClaim, [row("obsolete")]), false);
    assert.equal(finish(next, keptClaim, [row("still valid")]), true);
    next.exec("UPDATE brands SET link='https://brand.example/new' WHERE id='Custom'");
    assert.equal(feed(next).items.length, 3);
    const admin = store.listAdminWithdrawalSources(now, next);
    assert.ok(admin.filter(r => r.brandId.startsWith("Inherited")).every(r => r.status === "unconfigured" && r.customUrl === null));
    assert.equal(admin.find(r => r.brandId === "ExplicitSame").customUrl, same);
  } finally { next.close(); }
  const again = database(file);
  try {
    assert.deepEqual(claim(again, now, 8), []); assert.equal(feed(again).items.length, 3);
  } finally { again.close(); }
});

test("a legacy installation with no withdrawal URL column starts entirely unconfigured", t => {
  const db = database(); t.after(() => db.close()); add(db, "A");
  db.exec(`ALTER TABLE brands DROP COLUMN withdrawal_url;
    CREATE TABLE withdrawal_sources (
      brand_id TEXT PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE, source_url TEXT NOT NULL,
      next_check_at INTEGER NOT NULL DEFAULT 0, verified_at INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0, lease TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0);
    INSERT INTO withdrawal_sources (brand_id,source_url) SELECT id,link FROM brands;`);
  assert.deepEqual(claim(db), []);
  const [source] = store.listAdminWithdrawalSources(now, db);
  assert.equal(source.effectiveUrl, null); assert.equal(source.status, "unconfigured");
  assert.equal(source.brandUrl, "https://a.example/site");
  assert.equal(db.prepare("SELECT count(*) n FROM withdrawal_sources").get().n, 0);
});

test("each brand's admin preview lists only the first ten publishable amounts in source order", t => {
  const db = database(); t.after(() => db.close()); add(db,"A"); add(db,"B");
  const [a, b] = claim(db, now, 2);
  finish(db, a, Array.from({length:14}, (_,i)=>row("private-account-"+i,String(i+1)+".00")));
  finish(db, b, [row("private-other", "123.00")]);
  const [first, second] = store.listAdminWithdrawalSources(now, db);
  assert.equal(first.recordCount,14);
  assert.deepEqual(first.recentRecords, Array.from({length:10}, (_,i)=>expectedAdminRow(a,row("private-account-"+i,String(i+1)+".00"))));
  assert.deepEqual(second.recentRecords, [expectedAdminRow(b,row("private-other","123.00"))]);
  assert.doesNotMatch(JSON.stringify(first.recentRecords), /private|key|123\.00/);
  const [expired] = store.listAdminWithdrawalSources(now + 24*60*minute+1, db);
  assert.equal(expired.recordCount,0); assert.deepEqual(expired.recentRecords,[]);
});

test("full admin details return all retained withdrawals beyond the preview, scoped to one brand and redacted", t => {
  const db = database(); t.after(() => db.close()); add(db, "A"); add(db, "B");
  const [a, b] = claim(db, now, 2);
  const sourceRows = Array.from({ length: 100 }, (_, i) => ({ amount: String(i+1)+".00", currency: "MYR", occurredAt: i < 15 ? now - i*1000 : null }));
  // Only the first 100 source rows are retained. The second brand must be invisible in A's details.
  const input = [...sourceRows.slice(0,15).reverse(), ...sourceRows.slice(15)].map((r,i) => ({
    ...row("private-source-reference-" + i, r.amount, r.occurredAt), game: i % 2 ? null : "JILI",
  }));
  const expected = input.map(r => expectedAdminRow(a,r));
  assert.equal(finish(db, a, [...input, row("too-many", "723.45")]), true);
  assert.equal(finish(db, b, [row("private-other", "522.14")]), true);
  const details = store.getAdminWithdrawalRecords("A", now, db);
  assert.match(details.revision,/^[a-f0-9]{64}$/);
  assert.deepEqual(details, { brandId:"A", verifiedAt:now, records:expected, revision:store.listAdminWithdrawalSources(now,db).find(s=>s.brandId==="A").revision });
  assert.doesNotMatch(JSON.stringify(details), /private-source|private-other|522\.14|723\.45/);
  assert.deepEqual(store.listAdminWithdrawalSources(now, db)[0].recentRecords, expected.slice(0,10));
  const expired = store.getAdminWithdrawalRecords("A", now+24*60*minute+1, db);
  assert.deepEqual(expired.records, []);
  store.saveAdminWithdrawalSource("A", "https://a.example/new-source", a.url, now+minute, db);
  assert.deepEqual(store.getAdminWithdrawalRecords("A", now+minute, db), { brandId:"A", records:[], verifiedAt:null });
  assert.deepEqual(store.getAdminWithdrawalRecords("B", now+minute, db).records, [expectedAdminRow(b,row("private-other","522.14"))]);
});

test("full admin details distinguish existing unconfigured brands from unavailable directory entries", t => {
  const db = database(); t.after(() => db.close());
  add(db,"Empty",0,null); add(db,"Draft"); add(db,"Future");
  db.exec("UPDATE brands SET published=0 WHERE id='Draft'");
  db.prepare("UPDATE brands SET publish_at=? WHERE id='Future'").run(now+minute);
  assert.deepEqual(store.getAdminWithdrawalRecords("Empty",now,db), { brandId:"Empty",records:[],verifiedAt:null });
  for (const id of ["missing","Draft","Future"]) {
    assert.throws(() => store.getAdminWithdrawalRecords(id,now,db), e => e instanceof store.WithdrawalSettingsError && e.status === 404);
  }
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
    assert.equal(schedule("healthy"), now + 10_000);
    assert.equal(schedule("unsupported"), now + 30 * minute);
    assert.equal(schedule("fresh"), fresh + minute);
    const active = next.prepare("SELECT lease,lease_until FROM withdrawal_sources WHERE brand_id='active'").get();
    assert.deepEqual({ ...active }, { lease: "existing-lease", lease_until: heldUntil });
    assert.deepEqual(claim(next, rollout, 5).map(s => s.brandId).sort(), ["healthy", "overdue"]);
    assert.deepEqual(claim(next, fresh + minute - 1, 5), []);
    assert.deepEqual(claim(next, fresh + minute, 5).map(s => s.brandId), ["fresh"]);
  } finally { next.close(); }
});

test('individual brand feeds read their full history beyond the homepage limit and isolate check status', t => {
  const db = database(); t.after(() => db.close());
  for (const id of ['Older', 'A', 'B', 'C', 'D', 'E', 'Restricted', 'Unconfigured']) add(db, id);
  db.exec("UPDATE brands SET withdrawal_url=NULL WHERE id='Unconfigured'");
  const claims = new Map(claim(db, now, 10).map(c => [c.brandId,c]));
  finish(db, claims.get('Older'), [{ ...row('first', '30.00'), game: 'JILI' }, { ...row('second', '20.00'), game: 'META2' }], now);
  for (const id of ['A','B','C','D','E']) {
    finish(db, claims.get(id), Array.from({ length: 100 }, (_, i) => row(String(i), (i + 1) + '.00')), now + 1);
  }
  finish(db, claims.get('Restricted'), 'region-restricted', now + 2);
  const combined = feed(db, now + 2);
  assert.equal(combined.items.length, 500);
  assert.ok(combined.items.every(item => item.brandSlug !== 'older'));
  assert.equal(combined.restrictedSources, 1);
  const scoped = slug => store.getPublicBrandWithdrawalFeed(slug, now + 2, db);
  const older = scoped('older');
  assert.deepEqual(older.items.map(r => [r.brandSlug,r.game,r.amount]), [['older','JILI','30.00'],['older','META2','20.00']]);
  assert.equal(older.checkedAt, now); assert.equal(older.stale, false);
  assert.equal(older.restrictedSources, undefined); assert.equal(older.lastAttemptAt, undefined);
  assert.deepEqual(scoped('restricted'), { items: [], checkedAt: null, stale: false, restrictedSources: 1, lastAttemptAt: now + 2 });
  assert.deepEqual(scoped('unconfigured'), { items: [], checkedAt: null, stale: false });
  assert.equal(scoped('absent'), null); assert.equal(scoped(''), null);
  db.exec("UPDATE brands SET published=0 WHERE id='Older'");
  assert.equal(scoped('older'), null);
  db.prepare("UPDATE brands SET publish_at=? WHERE id='B'").run(now + minute);
  assert.equal(scoped('b'), null);
});

test("committed content and health transitions notify once; quiet and reordered snapshots back off without events", t => {
  const events = require(path.join(fixture, "withdrawal-events.js"));
  const emitted = t.mock.method(events, "publishWithdrawalChange", () => {});
  const db = database(); t.after(() => db.close()); add(db,"A");
  const check = (at, result) => finish(db,claim(db,at)[0],result,at);
  const due = () => store.listAdminWithdrawalSources(now,db)[0].nextCheckAt;
  const items = [row("first"),row("second","25.00")];
  check(now,items); assert.equal(due(),now+10_000); assert.equal(emitted.mock.callCount(),1);
  const rev=store.getAdminWithdrawalRecords("A",now,db).revision;
  check(now+10_000,items.slice().reverse()); assert.equal(due(),now+30_000); assert.equal(emitted.mock.callCount(),1);
  assert.equal(store.listAdminWithdrawalSources(now+10_000,db)[0].revision,rev);
  check(now+30_000,items); assert.equal(due(),now+60_000); assert.equal(emitted.mock.callCount(),1);
  const revised = [{ ...items[0],game:"JILI" },items[1]];
  check(now+60_000,revised); assert.equal(due(),now+70_000); assert.equal(emitted.mock.callCount(),2);
  const bad = claim(db,now+70_000)[0]; assert.throws(() => finish(db,bad,[row("bad","NaN")],now+70_000));
  assert.equal(emitted.mock.callCount(),2);
  finish(db,bad,"failed",now+70_000); assert.equal(emitted.mock.callCount(),3);
  check(now+130_000,"failed"); assert.equal(emitted.mock.callCount(),3);
  check(now+250_000,revised); assert.equal(emitted.mock.callCount(),4);
  store.publishElapsedWithdrawalChanges(now+430_001,db); assert.equal(emitted.mock.callCount(),5);
  store.publishElapsedWithdrawalChanges(now+435_001,db); assert.equal(emitted.mock.callCount(),5);
  store.publishElapsedWithdrawalChanges(now+24*60*minute+1,db); assert.equal(emitted.mock.callCount(),6);
  assert.deepEqual(feed(db,now+24*60*minute+1).items,[]);
  assert.ok(emitted.mock.calls.every(c=>c.arguments[0].brandSlug==="a"&&c.arguments[0].publicChanged&&c.arguments[0].adminChanged));
});

test("same-origin leases and provider Retry-After deadlines delay sibling sources without blocking other origins", t => {
  const db=database(); t.after(()=>db.close());
  add(db,"A",0,"https://shared.example/a"); add(db,"B",1,"https://shared.example/b"); add(db,"C",2);
  const claimed=claim(db,now,4);assert.deepEqual(claimed.map(c=>c.brandId),["A","C"]);
  assert.deepEqual(claim(db,now,4),[]);
  finish(db,claimed[0],{retryAfterAt:now+7*minute}); finish(db,claimed[1],[row("unrelated")]);
  assert.deepEqual(claim(db,now+6*minute,4).map(c=>c.brandId),["C"]);
  assert.deepEqual(claim(db,now+7*minute,4).map(c=>c.brandId),["B"]);
});
