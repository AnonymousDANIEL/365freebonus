import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = mkdtempSync(path.join(tmpdir(), "withdrawal-source-api-"));
function write(relative, contents) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
}
write("package.json", '{"type":"commonjs"}');
symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), path.join(root, "node_modules"), "dir");
for (const name of ["app/api/admin/withdrawal-sources/route", "app/api/admin/_security", "app/lib/auth-core",
  "app/lib/withdrawal-store", "app/lib/withdrawal-events", "app/lib/withdrawal-parser", "app/lib/withdrawal-fetch", "app/lib/image-url", "app/lib/sqlite"]) {
  const input = readFileSync(new URL("../" + name + ".ts", import.meta.url), "utf8");
  write(name + ".js", ts.transpileModule(input, { compilerOptions: { target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText);
}
write("app/chatgpt-auth.js", "exports.user=null;exports.getChatGPTUser=async()=>exports.user;");
write("app/lib/directory.js", "exports.PromotionValidationError=class extends Error{};exports.SettingsValidationError=class extends Error{};");
const require = createRequire(import.meta.url);
const routes = require(path.join(root, "app/api/admin/withdrawal-sources/route.js"));
const auth = require(path.join(root, "app/chatgpt-auth.js"));
const origin = "https://directory.example", endpoint = origin + "/api/admin/withdrawal-sources";
const oldUrl = process.env.APP_URL, oldData = process.env.DATA_DIR;
process.env.APP_URL = origin;
process.env.DATA_DIR = path.join(root, "db");
const db = require(path.join(root, "app/lib/sqlite.js")).getSqlite();
db.exec(`INSERT INTO brands(id,name,slug,link,category,tagline,description,color,icon,published)
  VALUES('alpha','Alpha','alpha','https://alpha.example/','All','','','','',1)`);
test.after(() => {
  db.close();
  if (oldUrl === undefined) delete process.env.APP_URL; else process.env.APP_URL = oldUrl;
  if (oldData === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldData;
  rmSync(root, { recursive: true, force: true });
});
const input = { brandId: "alpha", url: "https://feed.example/list", expectedUrl: null };
function put(value, headers = {}) {
  return routes.PUT(new Request(endpoint, { method: "PUT", headers: { origin, "content-type": "application/json", ...headers },
    body: JSON.stringify(value) }));
}

test("private source settings require a signed-in administrator and same-origin JSON mutations", async () => {
  for (const res of [await routes.GET(new Request(endpoint)), await routes.GET(new Request(endpoint + "?recordsFor=alpha")), await put(input)]) {
    assert.equal(res.status, 401); assert.equal(res.headers.get("cache-control"), "no-store");
  }
  auth.user = { username: "test-admin" };
  assert.equal((await put(input, { origin: "https://other.example" })).status, 403);
  assert.equal((await put(input, { "content-type": "text/plain" })).status, 415);
  assert.equal((await put({ brandId: "alpha", url: input.url })).status, 400);
  assert.equal((await put({ ...input, url: "https://10.0.0.1/" })).status, 400);
  const got = await routes.GET(new Request(endpoint)); assert.equal(got.status, 200);
  const idle = (await got.json()).sources[0];
  assert.deepEqual([idle.status, idle.customUrl, idle.effectiveUrl, idle.nextCheckAt, idle.recentRecords], ["unconfigured", null, null, null, []]);
  const saved = await put(input); assert.equal(saved.status, 200); assert.equal(saved.headers.get("cache-control"), "no-store");
  const row = (await saved.json()).sources[0]; assert.equal(row.customUrl, input.url); assert.equal(row.brandName, "Alpha");
  assert.equal(row.status, "pending");
  assert.equal((await put({ ...input, url: null })).status, 409);
  const restored = await put({ ...input, url: null, expectedUrl: input.url });
  assert.equal(restored.status, 200);
  const cleared = (await restored.json()).sources[0];
  assert.deepEqual([cleared.status, cleared.effectiveUrl, cleared.brandUrl], ["unconfigured", null, "https://alpha.example/"]);
});

test("the private details endpoint returns only the selected brand's retained records and safe game names", async () => {
  const details = query => routes.GET(new Request(endpoint + query));
  auth.user = null;
  assert.equal((await details("?recordsFor=")).status, 401);
  auth.user = { username: "test-admin" };
  for (const invalid of ["?recordsFor=", "?recordsFor=%20", "?recordsFor=alpha&recordsFor=beta", "?recordsFor=" + "x".repeat(129)]) {
    assert.equal((await details(invalid)).status, 400);
  }
  assert.equal((await details("?recordsFor=missing")).status, 404);
  const cleared = await details("?recordsFor=alpha");
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), { brandId: "alpha", verifiedAt: null, records: [] });
  const store = require(path.join(root, "app/lib/withdrawal-store.js")), now = Date.now() - 2 * 60_000;
  store.saveAdminWithdrawalSource("alpha", input.url, null, now, db);
  const [claim] = store.claimWithdrawalSources(1, now, db);
  const rows = Array.from({ length: 12 }, (_, i) => ({ key: "private-" + i, amount: (i + 1) + ".20", currency: "MYR", occurredAt: null, game: i === 3 ? "MEMBER private ID" : "JILI" }));
  store.finishWithdrawalCheck(claim, rows, now, db);
  const res = await details("?recordsFor=alpha");
  assert.equal(res.status, 200); assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal((await (await details("")).json()).sources[0].recentRecords.length, 10);
  const payload = await res.json();
  assert.equal(payload.brandId, "alpha"); assert.equal(payload.verifiedAt, now);
  assert.ok(payload.records.every(record => /^[a-f0-9]{64}$/.test(record.id)));
  assert.deepEqual(payload.records.map(({id, ...record}) => record),
    rows.map(({ key, game, ...rest }, i) => ({ ...rest, game: i === 3 ? null : "JILI" })));
  assert.doesNotMatch(JSON.stringify(payload), /MEMBER|private-|feed\.example|legacyKey|first_seen_at|arrival_order/);

  const later = now + 60_000;
  const [again] = store.claimWithdrawalSources(1, later, db);
  store.finishWithdrawalCheck(again, [rows[4], { key: "new", currency: "MYR", amount: "1000.00", occurredAt: null, game: "META2" }], later, db);
  const updated = await (await details("?recordsFor=alpha")).json();
  assert.equal(updated.verifiedAt, later);
  assert.equal(updated.records[0].game, "META2");
  assert.equal(updated.records[0].amount, "1000.00");
  assert.deepEqual(updated.records.slice(1), payload.records);
  const overview = (await (await details("")).json()).sources[0];
  assert.equal(overview.recordCount, 13);
  assert.deepEqual(overview.recentRecords, updated.records.slice(0,10));
  db.exec("UPDATE brands SET published=0 WHERE id='alpha'");
  assert.equal((await details("?recordsFor=alpha")).status, 404);
});
