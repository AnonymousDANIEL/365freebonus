import { createHash } from "node:crypto";
import { parse, type DefaultTreeAdapterTypes as HTML } from "parse5";
import { normalizedWithdrawalAmount } from "./withdrawal-parser";
import type { WithdrawalRecord } from "./withdrawal-types";

const maxPage = 1024 * 1024;
const maxRows = 500;
const currencies = new Set(Intl.supportedValuesOf("currency"));
const withdrawalLabel = /^(?:(?:live|recent|latest)\s+)?withdraw(?:al)?s?(?:\s+(?:history|list|records?))?$|^(?:(?:rekod|senarai) )?pengeluaran(?: (?:terkini|langsung))?$|^(?:实时|最新|最近)?(?:提款|提现)(?:记录|列表)?$/i;
const typeWithdrawal = /^(?:withdraw(?:al)?|pengeluaran|提款|提现)$/i;
const settled = /^(?:success(?:ful)?|completed|paid|settled|berjaya|selesai|成功|已完成|已支付)$/i;
const moneyPattern = /^(-?)(?:([a-z]{2,3})\s*)?((?:\d{1,3}(?:,\d{3})+|\d{1,13})(?:\.\d{1,4})?)(?:\s*([a-z]{2,3}))?$/i;
type PublicRow = { amount?: unknown; currency?: unknown; id?: unknown; time?: unknown; type?: unknown; status?: unknown };

function invalid(): never { throw new Error("Public withdrawal list format could not be verified"); }
function currencyCode(value: unknown) {
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  return code === "RM" ? "MYR" : currencies.has(code) ? code : null;
}

function publishedTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const iso = value.trim().replace(" ", "T");
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(iso);
  if (!match) return null;
  const day = new Date(match[1] + "T00:00:00Z"), instant = Date.parse(iso);
  if (!Number.isFinite(instant) || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== match[1]) return null;
  return instant > 0 ? instant : null;
}

function records(rows: PublicRow[], defaultCurrency?: unknown): WithdrawalRecord[] {
  if (rows.length > maxRows) invalid();
  const seen = new Map<string, WithdrawalRecord>();
  for (const row of rows) {
    if (row.type !== undefined && (typeof row.type !== "string" || !typeWithdrawal.test(row.type.trim()))) continue;
    if (row.status !== undefined && (typeof row.status !== "string" || !settled.test(row.status.trim()))) continue;
    if (typeof row.amount !== "number" && typeof row.amount !== "string") invalid();
    const money = moneyPattern.exec(String(row.amount).trim());
    if (!money) invalid();
    const declared = [defaultCurrency, row.currency, money[2], money[4]].filter(value => value !== undefined).map(currencyCode);
    const currency = declared[0];
    if (!currency || declared.some(code => code !== currency)) invalid();
    const amount = normalizedWithdrawalAmount(money[1] + money[3].replace(/,/g, ""));
    if (!amount) invalid();
    const occurredAt = publishedTime(row.time);
    // Without an explicit reference, indistinguishable rows collapse into one record.
    const id = row.id;
    if (id !== undefined && !((typeof id === "string" && id.trim() && id.length <= 256) || (typeof id === "number" && Number.isSafeInteger(id)))) invalid();
    const identity = id === undefined ? ["values", currency, amount, occurredAt] : ["id", String(id).trim()];
    const key = createHash("sha256").update(JSON.stringify(["public-withdrawal", ...identity])).digest("hex");
    const prior = seen.get(key);
    if (prior && (prior.amount !== amount || prior.currency !== currency || prior.occurredAt !== occurredAt)) invalid();
    seen.set(key, { key, currency, amount, occurredAt });
  }
  return [...seen.values()];
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// A public feed must explicitly classify its records. No currency, transaction type or date is inferred from its URL.
function jsonRecords(body: string): WithdrawalRecord[] | null {
  let feed: unknown;
  try { feed = JSON.parse(body); } catch { return invalid(); }
  if (!object(feed) || !Array.isArray(feed.withdrawals)) return null;
  const fields = new Set(["withdrawals", "currency", "deposits", "topups", "status"]);
  if (Object.keys(feed).some(field => !fields.has(field))) return null;
  if (feed.status !== undefined && (typeof feed.status !== "string" || !/^(success|ok)$/i.test(feed.status))) invalid();
  if (feed.withdrawals.length > maxRows) invalid();
  const permitted = new Set(["id", "amount", "currency", "occurredAt", "time", "type", "status", "user", "member", "username", "bank"]);
  return records(feed.withdrawals.map(row => {
    if (!object(row) || Object.keys(row).some(field => !permitted.has(field)) || ("time" in row && "occurredAt" in row)) invalid();
    return { id: row.id, amount: row.amount, currency: row.currency, time: row.occurredAt ?? row.time, type: row.type, status: row.status };
  }), feed.currency);
}

function attribute(element: HTML.Element, name: string): string | undefined {
  return element.attrs.find(attr => attr.name === name)?.value;
}
const inertTags = new Set(["script", "style", "template", "noscript", "textarea", "svg", "iframe"]);
function visible(node: HTML.Node) {
  if (!("tagName" in node)) return true;
  return !inertTags.has(node.tagName) && attribute(node, "hidden") === undefined && attribute(node, "inert") === undefined
    && attribute(node, "aria-hidden")?.toLowerCase() !== "true"
    && !/(?:^|\s)(?:hidden|d-none)(?:\s|$)/i.test(attribute(node, "class") ?? "")
    && !/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i.test(attribute(node, "style") ?? "");
}
function* walk(root: HTML.Node): Generator<HTML.Node> {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (!visible(node)) continue;
    yield node;
    if ("childNodes" in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
    }
  }
}
function textOf(element: HTML.Element) {
  let text = "";
  for (const node of walk(element)) {
    if ("value" in node) text += node.value;
  }
  return text.replace(/\s+/g, " ").trim();
}
function children(element: HTML.ParentNode) {
  return element.childNodes.filter((node): node is HTML.Element => "tagName" in node && visible(node));
}
function labeledTable(table: HTML.Element, previous?: HTML.Element) {
  const labels = [attribute(table, "aria-label")];
  const caption = children(table).find(child => child.tagName === "caption");
  if (caption) labels.push(textOf(caption));
  const explicit = labels.filter((value): value is string => value !== undefined);
  if (explicit.length) return explicit.every(label => withdrawalLabel.test(label.trim()));
  return !!previous && /^h[1-6]$/.test(previous.tagName) && withdrawalLabel.test(textOf(previous));
}

type Column = keyof PublicRow | "ignore";
const knownColumns: Array<[Column, RegExp]> = [
  ["amount", /^(?:(?:withdrawal|withdraw|payout) )?amount$|^(?:jumlah(?: pengeluaran)?|提款金额|提现金额|金额)$/i],
  ["currency", /^(?:currency|mata wang|币种|货币)$/i],
  ["id", /^(?:(?:withdrawal|transaction|reference) (?:id|no\.?|number)|reference|ref\.?|交易编号|提款编号)$/i],
  ["type", /^(?:type|transaction type|jenis(?: transaksi)?|类型|交易类型)$/i],
  ["status", /^(?:status|payment status|withdrawal status|状态|提款状态)$/i],
  ["time", /^(?:time|date|date (?:and |& )?time|withdrawal (?:date|time)|paid at|masa|tarikh|时间|提款时间|日期)$/i],
  ["ignore", /^(?:#|no\.?|member(?: id| name)?|user(?:name| id| name)?|player(?: id| name)?|name|bank(?: name)?|nama|ahli|pengguna|会员(?:名称)?|用户(?:名)?|银行)$/i],
];

function htmlRecords(body: string): WithdrawalRecord[] | null {
  if (!/<table\b/i.test(body)) return null;
  // Avoid giving the HTML tree builder documents dominated by arbitrarily deep or repeated markup.
  let tagCount = 0;
  for (let pos = body.indexOf("<"); pos >= 0; pos = body.indexOf("<", pos + 1)) {
    if (++tagCount > 12_000) return null;
  }
  let table: HTML.Element | undefined;
  const previous = new WeakMap<HTML.ParentNode, HTML.Element>();
  for (const node of walk(parse(body))) {
    if (!("tagName" in node) || !node.parentNode) continue;
    if (node.tagName === "table" && labeledTable(node, previous.get(node.parentNode))) {
      if (table) return null;
      table = node;
    }
    previous.set(node.parentNode, node);
  }
  if (!table) return null;
  const rows = children(table).filter(section => ["thead", "tbody"].includes(section.tagName))
    .flatMap(section => children(section).filter(row => row.tagName === "tr"));
  if (!rows.length || rows.length > maxRows + 1) invalid();
  const header = children(rows[0]);
  if (!header.length || header.length > 20 || header.some(cell => cell.tagName !== "th" || attribute(cell, "colspan") || attribute(cell, "rowspan"))) invalid();
  let defaultCurrency: string | undefined;
  const columns = header.map(cell => {
    const label = textOf(cell);
    const match = /^(.+?)\s*\(([A-Za-z]{2,3})\)$/.exec(label);
    const column = knownColumns.find(([, pattern]) => pattern.test(match ? match[1].trim() : label))?.[0];
    if (!column || (match && column !== "amount")) invalid();
    if (match) defaultCurrency = match[2];
    return column;
  });
  const dataColumns = columns.filter(column => column !== "ignore");
  if (!dataColumns.includes("amount") || new Set(dataColumns).size !== dataColumns.length) invalid();
  return records(rows.slice(1).map(row => {
    const cells = children(row);
    if (cells.length !== columns.length || cells.some(cell => cell.tagName !== "td" || attribute(cell, "colspan") || attribute(cell, "rowspan"))) invalid();
    const value: PublicRow = {};
    cells.forEach((cell, i) => {
      const column = columns[i];
      if (column === "ignore") return;
      const stamp = column === "time" ? children(cell).find(node => node.tagName === "time") : undefined;
      value[column] = stamp ? attribute(stamp, "datetime") ?? textOf(cell) : textOf(cell);
    });
    return value;
  }), defaultCurrency);
}

/** A null page has no verified public list. An identified list with ambiguous rows fails the refresh. */
export function parsePublicWithdrawalPage(body: string, contentType: string): WithdrawalRecord[] | null {
  if (body.length > maxPage) return null;
  if (contentType === "application/json" || /^application\/[\w.-]+\+json$/.test(contentType)) return jsonRecords(body);
  if (contentType === "text/html" || contentType === "application/xhtml+xml") return htmlRecords(body);
  return null;
}
