import { createHash } from "node:crypto";
import { parse, type DefaultTreeAdapterTypes as HTML } from "parse5";
import { normalizedWithdrawalAmount, normalizedWithdrawalGame } from "./withdrawal-parser";
import type { WithdrawalRecord } from "./withdrawal-types";

const maxPage = 1024 * 1024;
const maxHomepage = 4 * maxPage;
const maxRows = 500;
const currencies = new Set(Intl.supportedValuesOf("currency"));
const withdrawalLabel = /^(?:(?:live|recent|latest)\s+)?withdraw(?:al)?s?(?:\s+(?:history|list|records?))?$|^(?:(?:rekod|senarai) )?pengeluaran(?: (?:terkini|langsung))?$|^(?:实时|最新|最近)?(?:提款|提现)(?:记录|列表)?$/i;
const typeWithdrawal = /^(?:withdraw(?:al)?|pengeluaran|提款|提现)$/i;
const settled = /^(?:success(?:ful)?|completed|paid|settled|berjaya|selesai|成功|已完成|已支付)$/i;
const moneyPattern = /^(-?)(?:([a-z]{2,3})\s*)?((?:\d{1,3}(?:,\d{3})+|\d{1,13})(?:\.\d{1,4})?)(?:\s*([a-z]{2,3}))?$/i;
type PublicRow = { amount?: unknown; currency?: unknown; id?: unknown; time?: unknown; type?: unknown; status?: unknown; game?: unknown; provider?: unknown };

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

function recordKey(identity: (string | number | null)[]) {
  return createHash("sha256").update(JSON.stringify(["public-withdrawal", ...identity])).digest("hex");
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
    const game = normalizedWithdrawalGame(row.game) ?? normalizedWithdrawalGame(row.provider);
    // Without an explicit reference, indistinguishable rows collapse into one record.
    const id = row.id;
    if (id !== undefined && !((typeof id === "string" && id.trim() && id.length <= 256) || (typeof id === "number" && Number.isSafeInteger(id)))) invalid();
    const identity = id === undefined ? ["values", currency, amount, occurredAt] : ["id", String(id).trim()];
    const legacyKey = id === undefined && game ? recordKey(identity) : undefined;
    const key = legacyKey && game ? recordKey([...identity, game]) : recordKey(identity);
    const prior = seen.get(key);
    if (prior && (prior.amount !== amount || prior.currency !== currency || prior.occurredAt !== occurredAt
      || (game && prior.game && game !== prior.game))) invalid();
    seen.set(key, { key, currency, amount, occurredAt, game: game ?? prior?.game ?? null, ...(legacyKey ? { legacyKey } : {}) });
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
  const gameFields = ["gameName", "game_name", "game"];
  const providerFields = ["gameProvider", "game_provider", "providerName", "provider_name", "provider"];
  const permitted = new Set([...gameFields, ...providerFields, "id", "amount", "currency", "occurredAt", "time", "type", "status", "user", "member", "username", "bank"]);
  return records(feed.withdrawals.map(row => {
    if (!object(row) || Object.keys(row).some(field => !permitted.has(field)) || ("time" in row && "occurredAt" in row)) invalid();
    const label = (fields: string[]) => fields.map(field => normalizedWithdrawalGame(row[field])).find(value => value !== null
      && ![row.user, row.member, row.username, row.bank, row.id].some(privateField => normalizedWithdrawalGame(privateField)?.toLowerCase() === value.toLowerCase()));
    return { game: label(gameFields), provider: label(providerFields), id: row.id, amount: row.amount, currency: row.currency, time: row.occurredAt ?? row.time, type: row.type, status: row.status };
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
function sectionIsWithdrawal(label: string) {
  return withdrawalLabel.test(label.trim()) || /^(?:(?:latest|recent|live) )?successful withdrawals?$/i.test(label.trim());
}
function titleCell(row?: HTML.Element) {
  if (!row || row.parentNode?.nodeName !== "thead") return;
  const cells = children(row);
  return cells.length === 1 && /^(?:td|th)$/.test(cells[0].tagName)
    && /^(?:[2-9]|1\d|20)$/.test(attribute(cells[0], "colspan") ?? "") ? cells[0] : undefined;
}
function labeledTable(table: HTML.Element, previous?: HTML.Element) {
  const labels = [attribute(table, "aria-label")];
  const sections = children(table);
  const caption = sections.find(child => child.tagName === "caption");
  if (caption) labels.push(textOf(caption));
  const head = sections.find(child => child.tagName === "thead");
  const title = head && titleCell(children(head).find(child => child.tagName === "tr"));
  if (title) labels.push(textOf(title));
  const explicit = labels.filter((value): value is string => value !== undefined);
  const preceding = previous && /^h[1-6]$/.test(previous.tagName) ? textOf(previous) : "";
  if (/(?:demo|simulat|sample|ranking|pending|deposit|top[ -]?up|充值|存款)/i.test(preceding)) return false;
  return explicit.length ? explicit.every(sectionIsWithdrawal) : sectionIsWithdrawal(preceding);
}

function hasClass(element: HTML.Element, name: string) {
  return (attribute(element, "class") ?? "").split(/\s+/).includes(name);
}

function walletTable(table: HTML.Element): "live" | "unavailable" | null {
  let home = false, ranking = false, nested = false;
  for (let p = table.parentNode; p && "tagName" in p; p = p.parentNode) {
    if (p.tagName === "table") nested = true;
    if (attribute(p, "id") === "home-livetx") {
      ranking ||= hasClass(p, "LTR"); // The wallet's transaction-ranking view.
      home = true;
    }
    if (home && hasClass(p, "livetx-wrapper")) return ranking || nested ? "unavailable" : "live";
  }
  return null;
}

const depositLabel = /^(?:deposits?|top[ -]?ups?|充值|存款)$/i;
const amountOnly = (value: string) => {
  const money = moneyPattern.exec(value);
  return money && (currencyCode(money[2]) || currencyCode(money[4]));
};

function directElements(node: HTML.ParentNode) {
  return node.childNodes.filter((child): child is HTML.Element => "tagName" in child);
}

// Some skins append the payment state to the member label; never inspect the deposit-side
// fields or provider name for a withdrawal's status when both transactions share one row.
const nonWithdrawal = /(?:^|[^a-z])(?:deposits?|top[ _-]?ups?|pending|processing|failed|cancelled|canceled|declined|rejected|reversed|refunded|unpaid|unsettled|demo|sample|simulated)(?:$|[^a-z])|充值|存款|待处理|失败|取消/i;
function excludedWithdrawal(row: HTML.Element, member: HTML.Element, amount: HTML.Element) {
  if (nonWithdrawal.test(textOf(member))) return true;
  const markers = ["class", "data-status", "data-state", "data-type", "data-transaction-type", "aria-label", "title"];
  function marked(node: HTML.Element) {
    return markers.some(key => nonWithdrawal.test(attribute(node, key) ?? ""));
  }
  if (marked(row)) return true;
  for (const cell of [member, amount]) {
    for (const node of walk(cell)) if ("tagName" in node && marked(node)) return true;
  }
  return false;
}

function walletRows(table: HTML.Element): WithdrawalRecord[] | null {
  const sections = children(table);
  const descriptions = [attribute(table, "aria-label"), ...sections.filter(node => node.tagName === "caption").map(textOf)];
  if (descriptions.some(label => label !== undefined && !withdrawalLabel.test(label.trim()) && !/^live transactions?$/i.test(label.trim()))) return null;
  const head = sections.find(node => node.tagName === "thead");
  if (!head) return null;
  const headRows = directElements(head).filter(node => node.tagName === "tr");
  const title = headRows[0] && visible(headRows[0]) && children(headRows[0]).find(node => hasClass(node, "title"));
  if (!title || /simulated|demo|ranking|pending|sample/i.test(textOf(title))) return null;
  const labels = children(title).filter(node => hasClass(node, "list-type"));
  if (labels.length !== 1) return null;
  const heading = textOf(labels[0]);
  const withdrawalOnly = withdrawalLabel.test(heading);
  if (!withdrawalOnly && !/^live transactions?$/i.test(heading)) return null;
  // The wallet's original table keeps both groups in the DOM. Themes can hide the deposit columns and the entire second header row with CSS.
  const groups = headRows[1] ? directElements(headRows[1]) : [];
  const combined = groups.length === 2 && attribute(groups[0], "colspan") === "2"
    && attribute(groups[1], "colspan") === "3" && depositLabel.test(textOf(groups[0])) && typeWithdrawal.test(textOf(groups[1]));
  if (!combined && (!withdrawalOnly || groups.some(node => depositLabel.test(textOf(node))))) return null;
  const allRows = sections.filter(node => node.tagName === "tbody").flatMap(body => children(body).filter(row => row.tagName === "tr"));
  // A trusted widget that is still loading should preserve the previous verified snapshot.
  if (!allRows.length) throw new Error("Withdrawal widget is waiting for records");
  if (allRows.length > maxRows) invalid();
  const result: PublicRow[] = [];
  for (const row of allRows) {
    const cells = directElements(row);
    if (cells.some(cell => cell.tagName !== "td" || attribute(cell, "colspan") || attribute(cell, "rowspan"))) invalid();
    if (combined) {
      if (cells.length !== 5) invalid();
      const withdrawn = cells.slice(2);
      if (withdrawn.every(cell => /^[-–—]$/.test(textOf(cell)))) continue;
      if (!withdrawn.every(visible) || excludedWithdrawal(row, cells[2], cells[3])) continue;
      if (!amountOnly(textOf(cells[3])) || amountOnly(textOf(cells[2])) || amountOnly(textOf(cells[4]))) invalid();
      result.push({ amount: textOf(cells[3]), game: gameCell(cells[4], [cells[2]]) });
    } else {
      const shown = cells.filter(visible);
      if (shown.length !== 3) invalid();
      const memberLabel = textOf(shown[0]);
      if (excludedWithdrawal(row, shown[0], shown[1])) continue;
      // A withdrawal-only template can include a visible row label or render it through CSS beside a masked member.
      const marked = /player\s+withdrawal\s*$/i.test(memberLabel);
      if (!marked && !(hasClass(shown[1], "amount") && /[*•]{2,}/.test(memberLabel))) invalid();
      if (!amountOnly(textOf(shown[1])) || amountOnly(memberLabel) || amountOnly(textOf(shown[2]))) invalid();
      result.push({ amount: textOf(shown[1]), game: gameCell(shown[2], [shown[0]]) });
    }
  }
  return records(result);
}

type Column = keyof PublicRow | "ignore" | "member";
const knownColumns: Array<[Column, RegExp]> = [
  ["amount", /^(?:(?:withdrawal|withdraw|payout) )?amount$|^(?:jumlah(?: pengeluaran)?|提款金额|提现金额|金额)$/i],
  ["currency", /^(?:currency|mata wang|币种|货币)$/i],
  ["id", /^(?:(?:withdrawal|transaction|reference) (?:id|no\.?|number)|reference|ref\.?|交易编号|提款编号)$/i],
  ["type", /^(?:type|transaction type|jenis(?: transaksi)?|类型|交易类型)$/i],
  ["status", /^(?:status|payment status|withdrawal status|状态|提款状态)$/i],
  ["time", /^(?:time|date|date (?:and |& )?time|withdrawal (?:date|time)|paid at|masa|tarikh|时间|提款时间|日期)$/i],
  ["member", /^(?:member(?: id| name)?|user(?:name| id| name)?|player(?: id| name)?|name|nama|ahli|pengguna|会员(?:名称)?|用户(?:名)?)$/i],
  ["game", /^(?:game(?: name)?|permainan|nama permainan|游戏(?:名称)?)$/i],
  ["provider", /^(?:(?:game )?(?:provider|studio|platform)(?: name)?|平台(?:名称)?|游戏商)$/i],
  ["ignore", /^(?:#|no\.?|bank(?: name)?|银行)$/i],
];

function gameCell(cell: HTML.Element, privateCells: HTML.Element[]) {
  const game = normalizedWithdrawalGame(textOf(cell));
  if (!game) return null;
  for (const column of privateCells) {
    for (const node of walk(column)) {
      if ("value" in node && normalizedWithdrawalGame(node.value)?.toLowerCase() === game.toLowerCase()) return null;
    }
  }
  return game;
}

// Some public homepages label the transaction in the member cell instead of providing column headers.
function labeledPlayerRows(rows: HTML.Element[]): WithdrawalRecord[] {
  const result: PublicRow[] = [];
  for (const row of rows) {
    const cells = directElements(row);
    if (cells.length !== 3 || cells.some(cell => !visible(cell) || cell.tagName !== "td"
      || attribute(cell, "colspan") || attribute(cell, "rowspan"))) invalid();
    const [member, amount, game] = cells.map(textOf);
    if (excludedWithdrawal(row, cells[0], cells[1]) || nonWithdrawal.test(game)) continue;
    if (!/player\s+withdrawal\s*$/i.test(member) || /deposit|top[ -]?up|充值|存款/i.test(member)
      || !amountOnly(amount) || amountOnly(game)) invalid();
    result.push({ amount, game: gameCell(cells[2], [cells[0]]) });
  }
  return records(result);
}

function htmlRecords(body: string, widgetOnly = false): WithdrawalRecord[] | null {
  const widgetMarkers = body.includes("home-livetx") && body.includes("livetx-wrapper");
  if (body.length > maxHomepage || ((body.length > maxPage || widgetOnly) && !widgetMarkers) || !/<table\b/i.test(body)) return null;
  // Avoid giving the HTML tree builder documents dominated by arbitrarily deep or repeated markup.
  let tagCount = 0;
  for (let pos = body.indexOf("<"); pos >= 0; pos = body.indexOf("<", pos + 1)) {
    if (++tagCount > 12_000) return null;
  }
  let table: HTML.Element | undefined;
  let widget: WithdrawalRecord[] | null = null;
  const previous = new WeakMap<HTML.ParentNode, HTML.Element>();
  for (const node of walk(parse(body))) {
    if (!("tagName" in node) || !node.parentNode) continue;
    if (node.tagName === "table") {
      const context = widgetMarkers ? walletTable(node) : null;
      if (context === "live") {
        const rows = walletRows(node);
        if (rows !== null) {
          if (widget !== null || table) return null;
          widget = rows;
        }
      } else if (context === null && !widgetOnly && body.length <= maxPage && labeledTable(node, previous.get(node.parentNode))) {
        if (table || widget !== null) return null;
        table = node;
      }
    }
    previous.set(node.parentNode, node);
  }
  if (widget !== null || !table) return widget;
  const rows = children(table).filter(section => ["thead", "tbody"].includes(section.tagName))
    .flatMap(section => children(section).filter(row => row.tagName === "tr"));
  if (titleCell(rows[0])) rows.shift();
  if (!rows.length || rows.length > maxRows + 1) invalid();
  const header = children(rows[0]);
  if (header.every(cell => cell.tagName === "td")) return labeledPlayerRows(rows);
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
  const dataColumns = columns.filter(column => column !== "ignore" && column !== "member");
  if (!dataColumns.includes("amount") || new Set(dataColumns).size !== dataColumns.length) invalid();
  const amountIndex = columns.indexOf("amount");
  return records(rows.slice(1).flatMap(row => {
    const cells = children(row);
    if (cells.length !== columns.length || cells.some(cell => cell.tagName !== "td" || attribute(cell, "colspan") || attribute(cell, "rowspan"))) invalid();
    const amount = cells[amountIndex];
    const members = cells.filter((_, i) => columns[i] === "member");
    if ((members.length ? members : [amount]).some(member => excludedWithdrawal(row, member, amount))) return [];
    const otherCells = cells.filter((_, i) => ["member", "id", "ignore"].includes(columns[i]));
    const value: PublicRow = {};
    cells.forEach((cell, i) => {
      const column = columns[i];
      if (column === "ignore" || column === "member") return;
      if (column === "game" || column === "provider") {
        value[column] = gameCell(cell, otherCells);
        return;
      }
      const stamp = column === "time" ? children(cell).find(node => node.tagName === "time") : undefined;
      value[column] = stamp ? attribute(stamp, "datetime") ?? textOf(cell) : textOf(cell);
    });
    return [value];
  }), defaultCurrency);
}

/** Read only the visible wallet widget on an already fetched public homepage. */
export function parseHomepageWithdrawalWidget(body: string): WithdrawalRecord[] | null {
  return htmlRecords(body, true);
}

/** A null page has no verified public list. An identified list with ambiguous rows fails the refresh. */
export function parsePublicWithdrawalPage(body: string, contentType: string): WithdrawalRecord[] | null {
  if (contentType === "application/json" || /^application\/[\w.-]+\+json$/.test(contentType)) return body.length <= maxPage ? jsonRecords(body) : null;
  if (contentType === "text/html" || contentType === "application/xhtml+xml") return htmlRecords(body);
  return null;
}
