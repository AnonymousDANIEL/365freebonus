import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const fixture = mkdtempSync(path.join(tmpdir(), "365-withdrawal-source-"));
for (const name of ["withdrawal-source", "withdrawal-parser", "withdrawal-fetch"]) {
  const source = readFileSync(new URL("../app/lib/" + name + ".ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  } });
  writeFileSync(path.join(fixture, name + ".js"), compiled.outputText);
}
const { createWithdrawalReader } = createRequire(import.meta.url)(path.join(fixture, "withdrawal-source.js"));
test.after(() => rmSync(fixture, { recursive: true, force: true }));

const home = "https://brand.example/offer";
const feed = "https://brand.example/getLiveStat.php";
const html = [
  "<script>", "var USER = null;", "var MERCHANTID = 215;", 'var CURRENCY = "MYR";',
  'var CONFIG = {"DisplayLiveTx":1,"Config":"{}"};', 'var THEME = {"layout":{}};',
  "script.setAttribute('src', 'https://cdn.vefrop.com/mobile/wallet/app.js?v='+VERSION);", "</script>",
].join("\n");
const payload = JSON.stringify({ status: "SUCCESS", data: {
  DEPOSIT: [{ id: "1", cash: "999.99" }], WITHDRAW: [{ id: "2", cash: "-42.50", mobile: "private-value" }],
} });
function scenario(fixtures) {
  let now = 1_800_000_000_000;
  const calls = [];
  const read = createWithdrawalReader(async (url, options) => {
    calls.push([url, options]);
    const response = fixtures.shift();
    assert.ok(response, "unexpected source request");
    if (response instanceof Error) throw response;
    return { url, contentType: "text/html", ...response };
  }, () => now);
  return { read, calls, advance: ms => { now += ms; } };
}

test("validates the guest page and refreshes only the public widget on subsequent checks", async () => {
  const { read, calls, advance } = scenario([{ text: html }, { text: payload }, { text: payload }, { text: "Widget now disabled" }]);
  const rows = await read("http://brand.example/offer#section");
  assert.deepEqual(rows.map(({ amount, currency, occurredAt }) => [amount, currency, occurredAt]), [["42.50", "MYR", null]]);
  assert.doesNotMatch(JSON.stringify(rows), /999\.99|private-value/);
  advance(60_000);
  assert.deepEqual(await read(home), rows);
  advance(5 * 60_000);
  assert.equal(await read(home), null);
  assert.deepEqual(calls, [[home, undefined], [feed, { walletMerchantId: "215" }],
    [feed, { walletMerchantId: "215" }], [home, undefined]]);
});

test("a failed or unexpected widget response invalidates discovery before another attempt", async () => {
  for (const invalid of [new Error("offline"), { text: "garbled" }, { url: "https://another.example/", text: payload }]) {
    const { read, calls } = scenario([{ text: html }, invalid, { text: html }, { text: payload }]);
    await assert.rejects(read(home));
    assert.equal((await read(home)).length, 1);
    assert.deepEqual(calls.map(([url]) => url), [home, feed, home, feed]);
  }
});

test("only a recognized guest page from the configured origin can cause a widget request", async () => {
  for (const invalid of [{ text: "Not available in this region" }, { text: html, contentType: "text/plain" },
    { text: html, url: "https://elsewhere.example/wallet" }]) {
    const { read, calls } = scenario([invalid]);
    assert.equal(await read(home), null);
    assert.equal(calls.length, 1);
  }
  const { read, calls } = scenario([]);
  for (const url of ["ftp://brand.example/", "https://account:password@brand.example/", "invalid"]) {
    assert.equal(await read(url), null);
  }
  assert.equal(calls.length, 0);
});

test("distinguishes a provider's explicit regional denial from an empty or unrecognized document", async () => {
  const denied = '<h1>This Site is not Available in Your Country.</h1><script>/* telemetry */</script>';
  for (const [fixtures, expectedCalls] of [[[{ text: denied }], 1], [[{ text: html }, { text: denied }], 2]]) {
    const { read, calls } = scenario(fixtures);
    await assert.rejects(read(home), /restricts this region/);
    assert.equal(calls.length, expectedCalls);
  }
  const { read } = scenario([{ text: '<script>This Site is not Available in Your Country.</script>' }]);
  assert.equal(await read(home), null);
});
