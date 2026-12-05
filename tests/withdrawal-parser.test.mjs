import assert from "node:assert/strict";
import test from "node:test";
import { discoverWalletWithdrawalSource, parseWalletWithdrawals } from "../app/lib/withdrawal-parser.ts";

function guestPage(overrides = {}, loaderHost = "cdn.vefrop.com") {
  const values = {
    USER: null,
    MERCHANTID: 123,
    CURRENCY: "MYR",
    THEME: { layout: {} },
    CONFIG: { DisplayLiveTx: "1", Config: "{}" },
    ...overrides,
  };
  const declarations = Object.entries(values).map(([name, value]) => "var " + name + " = " + JSON.stringify(value) + ";");
  return [
    "<html><script>",
    ...declarations,
    "script.setAttribute('src', 'https://" + loaderHost + "/mobile/wallet/app.js?v='+VERSION);",
    "</script></html>",
  ].join("\n");
}

const expectedSource = { merchantId: "123", currency: "MYR" };
const response = (data, status = "SUCCESS") => JSON.stringify({ status, data });

test("discovers the anonymous wallet widget in the default home and supported custom homes", () => {
  assert.deepEqual(discoverWalletWithdrawalSource(guestPage()), expectedSource);
  const THEME = { layout: { Home: { html: '<div class="wallet livetx-wrapper visible"></div>' } } };
  assert.deepEqual(discoverWalletWithdrawalSource(guestPage({ THEME })), expectedSource);
});

test("rejects unrelated wallets, logged-in pages, rankings, hidden widgets and endpoint overrides", () => {
  const excluded = [
    guestPage({}, "example.org"),
    "<!--" + guestPage() + "-->",
    guestPage().replace("<script>", '<script type="text/plain">'),
    "<script>".repeat(8000),
    guestPage({ USER: { id: 1 } }),
    guestPage({ CONFIG: { DisplayLiveTx: 0, Config: "{}" } }),
    guestPage({ CONFIG: { DisplayLiveTx: 1, Config: JSON.stringify({ LiveTxRanking: "1" }) } }),
    guestPage({ CONFIG: { DisplayLiveTx: 1, Config: "invalid" } }),
    guestPage({ CURRENCY: "BONUS" }),
    guestPage({ MERCHANTID: "../another" }),
    guestPage({ THEME: { layout: { Home: { html: '<div class="old-livetx-wrapper"></div>' } } } }),
    guestPage({ THEME: { layout: { Home: { html: '<!-- <div class="livetx-wrapper"></div> -->' } } } }),
    guestPage() + '<script>_.setVar("liveStatURL", "/custom")</script>',
    '<div>Recent withdrawals</div>',
  ];
  for (const page of excluded) assert.equal(discoverWalletWithdrawalSource(page), null);
});

test("reads only WITHDRAW rows and publishes only amount, currency, opaque key and nullable time", () => {
  const body = response({
    DEPOSIT: [{ id: "11223344556", cash: "50000.00" }],
    WITHDRAW: [{ id: "21436587009", cash: "-012.5000", mobile: "PRIVATE MEMBER", site: "GAME STUDIO" }],
  });
  const records = parseWalletWithdrawals(body, "MYR");
  assert.equal(records.length, 1);
  const [record] = records;
  assert.match(record.key, /^[a-f0-9]{64}$/);
  assert.deepEqual(record, { key: record.key, amount: "12.50", currency: "MYR", occurredAt: null });
  assert.equal(parseWalletWithdrawals(body, "MYR")[0].key, record.key);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE MEMBER|STUDIO|21436587009|50000/);
});

test("distinguishes verified empty, duplicate, malformed and conflicting records", () => {
  assert.deepEqual(parseWalletWithdrawals(response({ WITHDRAW: [], DEPOSIT: [{ id: "23", cash: "125.10" }] }), "MYR"), []);
  const positive = { id: "1234", cash: 10 };
  const records = parseWalletWithdrawals(response({ WITHDRAW: [positive, { id: 1234, cash: "-10.00" }] }), "MYR");
  assert.equal(records.length, 1);
  assert.equal(records[0].amount, "10.00");
  for (const entry of [
    "not json",
    response({ DEPOSIT: [] }),
    response({ WITHDRAW: [] }, "FAILED"),
    response({ WITHDRAW: [null] }),
    response({ WITHDRAW: [{ id: 123, cash: "0.00" }] }),
    response({ WITHDRAW: [{ id: 123, cash: "-10xxx" }] }),
    response({ WITHDRAW: [{ cash: "-10" }] }),
    response({ WITHDRAW: [positive, { ...positive, cash: "15.00" }] }),
    response({ WITHDRAW: [positive, { id: 123, cash: "-10", type: "DEPOSIT" }] }),
    response({ WITHDRAW: [{ ...positive, status: "CANCELLED" }] }),
    response({ WITHDRAW: [{ ...positive, isSimulated: true }] }),
  ]) {
    assert.equal(parseWalletWithdrawals(entry, "MYR"), null);
  }
});
