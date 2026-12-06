import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";

const root = mkdtempSync(path.join(tmpdir(), "withdrawal-events-"));
const require = createRequire(import.meta.url);
function write(file, value) { const name = path.join(root, file); mkdirSync(path.dirname(name), { recursive: true }); writeFileSync(name, value); }
function compile(name, as = name) {
  const source = readFileSync(new URL("../" + name + ".ts", import.meta.url), "utf8");
  write(as + ".js", ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText);
}
write("package.json", '{"type":"commonjs"}');
compile("app/lib/withdrawal-events"); compile("app/lib/withdrawal-events", "worker-events");
compile("app/api/withdrawals/events/route"); compile("app/api/admin/withdrawal-sources/events/route");
write("app/lib/server-directory.js", 'exports.readPublicBrandIdBySlug = slug => slug === "listed" ? "public-id" : null;');
write("node_modules/next/headers.js", 'exports.cookies = async () => ({ get: () => ({value:"fixture-cookie"}) });');
write("app/lib/auth-core.js", 'exports.SESSION_COOKIE="fixture";exports.verifySession = (token, config) => token==="fixture-cookie" && config ? {sub:"test"} : null;');
write("app/lib/admin-credentials.js", "exports.getAdminAuthConfig = () => ({});");
write("app/lib/session-store.js", "exports.ok=true;exports.sessionIsActive = payload => exports.ok && payload?.sub === 'test';");
write("app/api/admin/_security.js", 'exports.ok=false;exports.authorizeAdmin = async () => { if(!exports.ok) throw Error("unauthorized"); };exports.apiError = () => new Response(null,{status:401});');
const bus = require(path.join(root, "worker-events.js")), transport = require(path.join(root, "app/lib/withdrawal-events.js"));
const pub = require(path.join(root, "app/api/withdrawals/events/route.js")), admin = require(path.join(root, "app/api/admin/withdrawal-sources/events/route.js"));
const security = require(path.join(root, "app/api/admin/_security.js")), session = require(path.join(root, "app/lib/session-store.js"));
const url = "https://example.test/api/withdrawals/events", req = (path = "", init) => new Request(url + path, init);
const decoder = new TextDecoder();
async function next(reader) { const { value, done } = await reader.read(); return done ? null : decoder.decode(value); }
const wait = millis => new Promise(resolve => setTimeout(resolve, millis));
const change = (brandSlug, publicChanged = true, adminChanged = true) => bus.publishWithdrawalChange({ brandSlug, publicChanged, adminChanged });
test.after(() => rmSync(root, { recursive: true, force: true }));

test("stream routes enforce scope and access before opening, and HEAD does not open a stream", async () => {
  for (const bad of ["?brand=", "?brand=%20x", "?brand=foo&brand=listed", "?brand=" + "a".repeat(101)]) assert.equal(pub.GET(req(bad)).status, 400);
  assert.equal(pub.GET(req("?brand=hidden")).status, 404);
  for (const site of ["cross-site", "same-site"]) assert.equal(pub.GET(req("", { headers: { "sec-fetch-site": site } })).status, 403);
  assert.equal(pub.HEAD().body, null);
  security.ok = false;
  assert.equal((await admin.GET(req())).status, 401); assert.equal((await admin.HEAD(req())).status, 401);
  security.ok = true;
  assert.equal((await admin.GET(req("", { headers: { "sec-fetch-site": "cross-site" } }))).status, 403);
  const head = await admin.HEAD(req()); assert.equal(head.status, 204); assert.equal(head.body, null);
});

test("committed changes from a separately loaded worker bundle coalesce and reach only subscribed views", async () => {
  const hits = { all: 0, selected: 0, other: 0, admin: 0 };
  const clean = Object.entries({ all: {view:"public"}, selected: {view:"public",brandSlug:"listed"},
    other: {view:"public",brandSlug:"other"}, admin: {view:"admin"} })
    .map(([key,scope]) => transport.subscribeWithdrawalChanges(scope, () => hits[key]++));
  try {
    change("listed", false, true); await wait(270);
    assert.deepEqual(hits,{all:0,selected:0,other:0,admin:1});
    change("listed", true, false); change("listed", true, false); await wait(270);
    assert.deepEqual(hits,{all:1,selected:1,other:0,admin:1});
    change("other", false, false); await wait(270);
    assert.deepEqual(hits,{all:1,selected:1,other:0,admin:1});
    change("*", true, true); await wait(270);
    assert.deepEqual(hits,{all:2,selected:2,other:1,admin:2});
  } finally { for (const stop of clean) stop(); }
});

test("handshake catches up on missed changes and only empty invalidations cross the public stream", async () => {
  const ac = new AbortController();
  const res = pub.GET(req("?brand=listed", { signal: ac.signal }));
  assert.equal(res.status, 200); assert.match(res.headers.get("content-type"), /^text\/event-stream/);
  assert.match(res.headers.get("cache-control"), /no-transform/); assert.equal(res.headers.get("x-accel-buffering"),"no");
  const reader = res.body.getReader();
  try {
    assert.match(await next(reader), /event: ready\ndata: \{\}/);
    change("listed"); change("listed"); await wait(270);
    assert.equal(await next(reader), "event: change\ndata: {}\n\n");
    ac.abort(); assert.equal(await next(reader), null);
    change("listed");
    const second = pub.GET(req("?brand=listed")), again = second.body.getReader();
    assert.match(await next(again), /event: ready/); await again.cancel();
  } finally { ac.abort(); await reader.cancel(); }
});

test("revoking an open admin session closes the stream before another change is exposed", async () => {
  security.ok = true; session.ok = true;
  const res = await admin.GET(req());
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  try {
    assert.match(await next(reader), /event: ready/);
    change("sensitive-config", false, true); await wait(270);
    assert.equal(await next(reader), "event: change\ndata: {}\n\n");
    session.ok = false;
    change("sensitive-config", false, true); await wait(270);
    assert.equal(await next(reader), null);
  } finally { await reader.cancel(); session.ok = true; security.ok = false; }
});

test("slow readers are disconnected instead of accumulating an unbounded notification queue", async () => {
  const res = pub.GET(req());
  for (let i=0;i<5;i++) { change("listed"); await wait(240); }
  const reader = res.body.getReader();
  const frames = []; let frame;
  while ((frame=await next(reader))!==null) frames.push(frame);
  assert.equal(frames.length, 4);
  assert.match(frames[0], /ready/); assert.ok(frames.slice(1).every(value=>value==="event: change\ndata: {}\n\n"));
});

test("one shutdown listener per signal drains every active stream without taking over Node termination", () => {
  // Use a separate Node process so signals never touch the test runner. Model Next's own signal handlers.
  const fixture = path.join(root, "shutdown.cjs");
  write("shutdown.cjs", `
    const assert = require("node:assert/strict"), bus = require("./worker-events.js");
    const signal = process.argv[2], view = { view: "public" }, request = () => new Request("http://example.test/");
    (async () => {
      const baseline = process.listenerCount(signal);
      const bare = bus.openWithdrawalEvents(request(), view);
      assert.equal(process.listenerCount(signal), baseline); await bare.body.cancel();
      let hostCalls = 0; const host = () => hostCalls++; process.on(signal, host);
      const first = bus.openWithdrawalEvents(request(), view), second = bus.openWithdrawalEvents(request(), view);
      assert.equal(process.listenerCount(signal), baseline + 2);
      await first.body.cancel(); await second.body.cancel();
      assert.equal(process.listenerCount(signal), baseline + 1);
      const readers = [1,2].map(() => bus.openWithdrawalEvents(request(), view).body.getReader());
      for (const reader of readers) await reader.read();
      const closed = Promise.all(readers.map(r => r.read())); process.kill(process.pid, signal);
      const timer = setTimeout(() => {process.exit(1)}, 2000);
      assert.ok((await closed).every(r=>r.done)); clearTimeout(timer);
      assert.equal(hostCalls, 1); assert.equal(process.listenerCount(signal), baseline + 1);
      assert.equal(bus.openWithdrawalEvents(request(),view).status,503);
    })().catch(err=>{console.error(err);process.exit(1)});
  `);
  for (const signal of ["SIGTERM", "SIGINT"]) execFileSync(process.execPath, [fixture, signal], {timeout: 5000});
});
