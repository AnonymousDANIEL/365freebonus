import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// The application bundler resolves extensionless TypeScript imports.
registerHooks({ resolve(specifier, context, next) {
  return next(specifier === "./withdrawal-parser" && context.parentURL?.endsWith("/withdrawal-page.ts")
    ? "./withdrawal-parser.ts" : specifier, context);
} });
const { parsePublicWithdrawalPage } = await import("../app/lib/withdrawal-page.ts");
const parse = html => parsePublicWithdrawalPage(html, "text/html");
const row = (member, money, game = "Game studio") => `<tr><td>60******435<small>${member}</small></td><td>${money}</td><td>${game}</td></tr>`;
const table = (heading, head, tail, attributes = "") => `<table ${attributes}><thead><tr><td colspan="3">${heading}</td></tr>${head}</thead><tbody>${tail}</tbody></table>`;
const cols = "<tr><th>Player</th><th>Amount (MYR)</th><th>Game provider</th></tr>";
const cash = rows => rows?.map(({ amount, currency, occurredAt }) => [amount, currency, occurredAt]);

test("reads a generic homepage panel with an in-table title followed by named columns", () => {
  const deposit = table("Live deposits", cols, row("PLAYER DEPOSIT", "RM887.65"));
  const withdrawal = table("Latest Successful Withdrawals", cols, row("", "RM25.88") + row("PLAYER DEPOSIT", "RM777")
    + row("PLAYER WITHDRAWAL", "RM666").replace("<tr>", '<tr data-status="pending">'));
  assert.deepEqual(cash(parse(deposit + withdrawal)), [["25.88", "MYR", null]]);
  assert.equal(parse(table("Live deposits", cols, row("", "RM120"), 'aria-label="Live Withdraw"')), null);
});

test("reads visible player withdrawal rows without column headers or vendor-specific wrappers", () => {
  const body = row("PLAYER WITHDRAWAL", "RM25.88") + row("PLAYER DEPOSIT", "RM850.55") + row("PLAYER WITHDRAWAL", "RM56.05", "Pending");
  for (const html of [
    table("LIVE WITHDRAW", "", body),
    `<section><h2>Latest Successful Withdrawals</h2><table><tbody>${body}</tbody></table></section>`,
    `<table><caption>Live Withdrawals</caption><tbody>${body}</tbody></table>`,
  ]) {
    const rows = parse(html);
    assert.deepEqual(cash(rows), [["25.88", "MYR", null]]);
    assert.equal(rows[0].game, "Game studio");
    assert.doesNotMatch(JSON.stringify(rows), /850\.55|60\*/);
  }
});

test("excludes hidden, simulated or ranking panels and rejects unmarked rows, extra amounts and ambiguous currencies", () => {
  const good = table("LIVE WITHDRAW", "", row("PLAYER WITHDRAWAL", "RM25.88"));
  for (const html of [`<div hidden>${good}</div>`, `<h2>Demo withdrawals</h2>${good}`, good.replace("LIVE WITHDRAW", "Withdrawal ranking")]) {
    assert.equal(parse(html), null);
  }
  for (const html of [good.replace("PLAYER WITHDRAWAL", "Player"), good.replace("Game studio", "USD1.00"),
    good.replace("RM25.88", "25.88"), good.replace("RM25.88", "RM25.88 USD"), good.replace("<small>", "<small hidden>")]) {
    assert.throws(() => parse(html), /format could not be verified/);
  }
});

test("named game and provider columns stay paired with the withdrawal regardless of column order", () => {
  const head = "<tr><th>Game provider</th><th>Amount</th><th>Bank</th><th>Game name</th><th>Player</th></tr>";
  const rows = [
    ["ACEWIN", "RM201.20", "Private Bank", "<span>Dolphin Reef</span>", "private-one"],
    ["TWOJ2", "RM10.28", "Private Bank", "", "private-two"],
    ["JILI", "RM112.56", "Private Bank", "<span hidden>wrong</span>", "private-three"],
    ["", "RM80.80", "Private Bank", "Private-Four", "private-four"],
    ["", "RM6.28", "Private Bank", "PRIVATE BANK", "private-five"],
  ].map(cells => "<tr>" + cells.map(cell => "<td>" + cell + "</td>").join("") + "</tr>").join("");
  const result = parse(table("LIVE WITHDRAW", head, rows));
  assert.deepEqual(result.map(({ amount, game }) => [amount, game]), [
    ["201.20", "Dolphin Reef"], ["10.28", "TWOJ2"], ["112.56", "JILI"], ["80.80", null], ["6.28", null],
  ]);
  assert.doesNotMatch(JSON.stringify(result), /private|wrong/i);
});
