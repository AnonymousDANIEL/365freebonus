import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const fixture = mkdtempSync(path.join(tmpdir(), "365-withdrawal-source-"));
symlinkSync(new URL("../node_modules", import.meta.url), path.join(fixture, "node_modules"), "dir");
for (const name of ["withdrawal-source", "withdrawal-parser", "withdrawal-fetch", "withdrawal-page"]) {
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

const table = `<section><h2>Live withdrawals</h2><table>
  <thead><tr><th>Member</th><th>Amount (MYR)</th><th>Time</th><th>Type</th><th>Status</th></tr></thead><tbody>
  <tr><td>private member</td><td>RM&nbsp;1,234.50</td><td><time datetime="2026-11-01T12:34:00+08:00">Noon</time></td><td>Withdrawal</td><td>Paid</td></tr>
  <tr><td>another member</td><td>12.50</td><td>12:34</td><td>Withdrawal</td><td>Completed</td></tr>
  <tr><td>a third member</td><td>12.50</td><td>12:34</td><td>Withdrawal</td><td>Completed</td></tr>
  <tr><td>private member</td><td>800.00</td><td>12:56</td><td>Deposit</td><td>Completed</td></tr>
  <tr><td>private member</td><td>900.00</td><td>12:57</td><td>Withdrawal</td><td>Pending</td></tr>
  </tbody></table></section>`;

test("reads only an explicitly labeled public table, filters other transaction types and preserves published times", async () => {
  const deposits = table.replace("Live withdrawals", "Live deposits").replace("1,234.50", "2,345.00");
  const { read, calls } = scenario([{ text: deposits + table }, { text: table }]);
  const rows = await read(home);
  assert.deepEqual(rows.map(r => [r.currency, r.amount, r.occurredAt]), [
    ["MYR", "1234.50", Date.UTC(2026, 10, 1, 4, 34)], ["MYR", "12.50", null],
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /member|800\.00|900\.00|2345\.00/);
  assert.deepEqual(await read(home), rows);
  assert.deepEqual(calls.map(([url]) => url), [home, home]);
});

test("never reads hidden tables, scripted demos, ambiguous tables, or generic transaction sections", async () => {
  const unknown = [
    table.replace("Live withdrawals", "Live transactions"), table.replace("Live withdrawals", "Simulated withdrawals"),
    `<template>${table}</template>`, `<div hidden>${table}</div>`, `<div aria-hidden="true">${table}</div>`,
    `<script>${JSON.stringify(table)}</script>`, table + table,
    table.replace("<table>", "<table aria-label='Deposits'>"), html.replace('"DisplayLiveTx":1', '"DisplayLiveTx":0') + table,
  ];
  for (const text of unknown) {
    const { read, calls } = scenario([{ text }]);
    assert.equal(await read(home), null);
    assert.equal(calls.length, 1);
  }
});

test("requires a valid amount, unambiguous currency and consistent columns in a labeled table", async () => {
  for (const text of [table.replace("RM&nbsp;", "USD "), table.replace("RM&nbsp;1,234.50", "RM1,23.45"),
    table.replace("Amount (MYR)", "Amount"), table.replace("Amount (MYR)", "Projected amount (MYR)")]) {
    const { read } = scenario([{ text }]);
    await assert.rejects(read(home), /format could not be verified/);
  }
});

test("a direct JSON feed supplies its own currency, filters deposits, and rejects ambiguous payloads", async () => {
  const row = { id: "provider-ref-73", amount: "20.00", username: "private-value", type: "withdrawal" };
  const json = data => ({ text: JSON.stringify(data), contentType: "application/json" });
  const { read } = scenario([
    json({ currency: "MYR", withdrawals: [row, { ...row, id: 11, type: "deposit", amount: "600" }], deposits: [row] }),
    json({ currency: "MYR", withdrawals: [] }), json({ transactions: [row] }),
    json({ currency: "MYR", withdrawals: [row], demo: true }), json({ withdrawals: [row] }),
    json({ currency: "MYR", withdrawals: [row, { ...row, amount: "999" }] }),
  ]);
  const rows = await read(home);
  assert.deepEqual(rows.map(({ currency, amount }) => [currency, amount]), [["MYR", "20.00"]]);
  assert.doesNotMatch(JSON.stringify(rows), /provider-ref|private-value|600/);
  assert.deepEqual(await read(home), []);
  assert.equal(await read(home), null);
  assert.equal(await read(home), null);
  await assert.rejects(read(home));
  await assert.rejects(read(home));
});
