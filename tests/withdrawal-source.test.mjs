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
  DEPOSIT: [{ id: "1", cash: "999.99", site: "Wrong Game" }], WITHDRAW: [{ id: "2", cash: "-42.50", mobile: "private-value", site: "LUCKY365" }],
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
  assert.equal(rows[0].game, "LUCKY365");
  assert.doesNotMatch(JSON.stringify(rows), /999\.99|private-value|Wrong Game/);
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

const inlineLoader = '<script src="https://cdn.vefrop.com/mobile/wallet/app.js?v=7992"></script>';
const splitHeader = '<tr><td colspan="2" class="green">DEPOSIT</td><td colspan="3" class="red">WITHDRAW</td></tr>';
const dashboard = "https://brand.example/";
function homepageWidget({ title = "LIVE WITHDRAW", columns = splitHeader, body, widgetClass = "" }) {
  return `<div class="livetx-wrapper"><div id="home-livetx" class="${widgetClass}"><table>
    <thead><tr><td class="title" colspan="5"><span class="list-type">${title}</span>
    <div class="live main-blink-me">LIVE<span></span></div></td></tr>${columns}</thead>
    <tbody>${body}</tbody></table></div></div>`;
}
// The site's theme can hide cells 1 and 2 with CSS. They still precede the withdrawal in the DOM.
const twinRow = '<tr><td>deposit-member</td><td class="amount">RM981.35</td><td>60******123</td><td class="amount">RM25.88</td><td>Game studio</td></tr>';
const depositOnlyRow = '<tr><td>deposit-member</td><td class="amount">RM310.00</td><td> - </td><td> - </td><td> - </td></tr>';
function renderedTableRead(text) { return scenario([{ text }]).read(dashboard); }

test("reads only the withdrawal side of the public homepage wallet from inside the table header", async () => {
  const unrelated = '<aside><table><tr><td>Site total</td><td>RM555.15</td></tr></table></aside>';
  const body = twinRow + depositOnlyRow + twinRow.replace("RM25.88", "RM56.05").replace("Game studio", "JILI");
  for (const title of ["LIVE WITHDRAW", "LIVE TRANSACTION"]) {
    const html = unrelated + homepageWidget({ title, body });
    const newer = homepageWidget({ title, body: twinRow.replace("RM25.88", "RM150.00") });
    const { read, calls } = scenario([{ text: html }, { text: html }, { text: newer }]);
    const rows = await read(dashboard);
    assert.deepEqual(rows.map(({ amount, currency, occurredAt }) => [amount, currency, occurredAt]), [
      ["25.88", "MYR", null], ["56.05", "MYR", null],
    ]);
    assert.deepEqual(rows.map(row => Object.keys(row).sort()), Array(2).fill(["amount", "currency", "game", "key", "legacyKey", "occurredAt"]));
    assert.deepEqual(rows.map(row => row.game), ["Game studio", "JILI"]);
    assert.doesNotMatch(JSON.stringify(rows), /member|60\*|981\.35|310\.00|555\.15/);
    assert.deepEqual(await read(dashboard), rows);
    assert.deepEqual((await read(dashboard)).map(row => row.amount), ["150.00"]);
    assert.deepEqual(calls, Array(3).fill([dashboard, undefined]));
  }
});

test("reads a rendered withdrawal-only homepage panel even with an external wallet asset and no bootstrap", async () => {
  const row = (tag, cash) => `<tr><td>60******123<small>${tag}</small></td><td class="amount">${cash}</td><td>Game studio</td></tr>`;
  const body = row("PLAYER WITHDRAWAL", "RM25.88") + row("PLAYER WITHDRAWAL", "RM181.62").replace("Game studio", "MEGA888");
  const { read, calls } = scenario([{ text: inlineLoader + homepageWidget({ columns: "", body }) }]);
  const rows = await read(dashboard);
  assert.deepEqual(rows.map(row => [row.amount, row.currency, row.occurredAt]), [
    ["25.88", "MYR", null], ["181.62", "MYR", null],
  ]);
  assert.deepEqual(rows.map(row => row.game), ["Game studio", "MEGA888"]);
  assert.deepEqual(calls, [[dashboard, undefined]]);
});

test("hidden, ranking and explicitly disabled home wallet panels never supply transaction amounts", async () => {
  const enabled = homepageWidget({ body: twinRow });
  for (const text of [
    `<template>${enabled}</template>`, `<section aria-hidden="true">${enabled}</section>`,
    homepageWidget({ title: "TRANSACTION RANKING", body: twinRow }),
    homepageWidget({ widgetClass: "LTR", body: twinRow }),
    html.replace('"DisplayLiveTx":1', '"DisplayLiveTx":0') + enabled,
    html.replace("var USER = null;", 'var USER = {"id":9};') + enabled,
    enabled.replace("home-livetx", "archived-example"),
  ]) {
    const { read, calls } = scenario([{ text }]);
    assert.equal(await read(dashboard), null);
    assert.deepEqual(calls, [[dashboard, undefined]]);
  }
});

test("a malformed withdrawal amount invalidates the new homepage snapshot even with a valid deposit", async () => {
  const broken = twinRow.replace("RM25.88", "format changed");
  await assert.rejects(renderedTableRead(homepageWidget({ body: twinRow + broken })));
});

test("recognizes a populated widget in a large homepage but never treats its bare shell or changed group labels as withdrawals", async () => {
  const padding = "<!--" + ".".repeat(1280 * 1024) + "-->";
  const large = padding + homepageWidget({ body: twinRow });
  assert.deepEqual((await renderedTableRead(large)).map(row => row.amount), ["25.88"]);
  await assert.rejects(renderedTableRead(homepageWidget({ body: "" })), /waiting for records/i);
  assert.deepEqual(await renderedTableRead(homepageWidget({ body: depositOnlyRow })), []);
  for (const text of [
    homepageWidget({ columns: splitHeader.replace("WITHDRAW", "CASH IN"), body: twinRow }),
    homepageWidget({ columns: splitHeader.replace("DEPOSIT", "WITHDRAW").replace('class="red">WITHDRAW', 'class="red">DEPOSIT'), body: twinRow }),
  ]) assert.equal(await renderedTableRead(text), null);
});

test("only completed withdrawals count when a mixed widget supplies transaction states per cell", async () => {
  const memberRow = (label, value) => twinRow.replace("60******123", `60******123 <small>${label}</small>`).replace("RM25.88", value);
  const amountRow = (attrs, value) => twinRow.replace('class="amount">RM25.88', `${attrs}>${value}`);
  const body = [
    memberRow("PLAYER WITHDRAWAL · PENDING", "RM311.01"),
    memberRow("PLAYER DEPOSIT", "RM311.02"),
    amountRow('class="amount failed"', "RM311.03"),
    amountRow('class="amount" data-status="failed"', "RM311.04"),
    amountRow('class="amount" data-status="completed"', "RM56.05"),
    twinRow.replace("deposit-member", 'deposit-member <small>PENDING</small>'),
  ].join("");
  const rows = await renderedTableRead(homepageWidget({ body }));
  assert.deepEqual(rows.map(row => row.amount), ["56.05", "25.88"]);
});

test("region-denial diagnostics distinguish the homepage, an exact link and the widget without exposing paths or queries", async () => {
  const denied = "<h1>This site is not available in your country.</h1>";
  for (const [start, bodies, expected] of [
    ["https://brand.example/", [denied], "on homepage"],
    ["https://brand.example/RF123?ref=private", [denied], "on source page"],
    ["https://brand.example/", [html, denied], "on withdrawal feed"],
  ]) {
    const messages = [];
    const read = createWithdrawalReader(async url => ({ url, contentType: "text/html", text: bodies.shift() }), Date.now,
      (host, message) => messages.push([host, message]));
    await assert.rejects(read(start), /restricts this region/);
    assert.deepEqual(messages, [["brand.example", "provider restricts this region " + expected]]);
  }
});

test("direct feeds associate game names or providers only with their own withdrawal", async () => {
  const rows = [
    { amount: 20, gameName: "Dolphin Reef", provider: "MEGA888" }, { amount: 20, provider: "MEGA888" },
    { amount: 20, provider_name: "JILI" }, { id: "x", amount: 10, game: "ALICE", username: "Alice", bank: "Private Bank" },
    { amount: 30, provider: "<b>private</b>" }, { amount: 15, game_name: "DEPOSIT GAME", type: "deposit" },
  ];
  const fixture = withdrawals => ({ text: JSON.stringify({ currency: "MYR", withdrawals }), contentType: "application/json" });
  const { read } = scenario([fixture(rows), fixture(rows.toReversed())]);
  const first = await read(home);
  assert.deepEqual(first.map(record => record.game), ["Dolphin Reef", "MEGA888", "JILI", null, null]);
  assert.doesNotMatch(JSON.stringify(first), /Alice|Private Bank|DEPOSIT GAME|<b>/);
  const firstGroup = first.slice(0, 3);
  assert.equal(new Set(firstGroup.map(r => r.key)).size, 3);
  assert.equal(new Set(firstGroup.map(r => r.legacyKey)).size, 1);
  const legacy = await scenario([fixture([{ amount: 20 }])]).read(home);
  assert.equal(firstGroup[0].legacyKey, legacy[0].key);
  assert.equal(first[3].legacyKey, undefined);
  assert.deepEqual((await read(home)).map(r => r.key).toReversed(), first.map(r => r.key));
});
