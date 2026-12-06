import { createHash } from "node:crypto";
import type { WithdrawalRecord } from "./withdrawal-types";

const currencies = new Set(Intl.supportedValuesOf("currency"));
const enabledFlags = new Set<unknown>([1, "1", true]);
const inactiveRanking = new Set<unknown>([undefined, null, false, 0, "0", ""]);
const walletRowFields = new Set(["id", "cash", "mobile", "site"]);
const walletLoader = /^[ \t]*script\.setAttribute\(\s*['"]src['"]\s*,\s*['"]https:\/\/cdn\.vefrop\.com\/mobile\/wallet\/app\.js\?v=['"]\s*\+\s*VERSION\s*\)\s*;?[ \t]*\r?$/m;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The guest wallet publishes these variables as single-line JSON literals.
// Never execute third-party scripts or follow an endpoint found in a page.
function setting(script: string, name: string): unknown {
  const line = new RegExp("^[ \\t]*var " + name + "[ \\t]*=[ \\t]*(.+?);[ \\t]*\\r?$", "m").exec(script);
  if (!line) return undefined;
  try { return JSON.parse(line[1]); } catch { return undefined; }
}

// Consume each raw script/comment once even if a provider returns truncated HTML.
function* walletTags(html: string) {
  const openings = /<!--|<(script|div)\b([^<>]*)>/gi;
  const scriptEnd = /<\/script\s*>/gi;
  let tag;
  while ((tag = openings.exec(html))) {
    if (tag[0] === "<!--") {
      const end = html.indexOf("-->", openings.lastIndex);
      if (end < 0) return;
      openings.lastIndex = end + 3;
    } else if (tag[1].toLowerCase() === "div") {
      yield { name: "div", attributes: tag[2], content: "" };
    } else {
      const start = openings.lastIndex;
      scriptEnd.lastIndex = start;
      const end = scriptEnd.exec(html);
      if (!end) return;
      openings.lastIndex = scriptEnd.lastIndex;
      yield { name: "script", attributes: tag[2], content: html.slice(start, end.index) };
    }
  }
}

function showsLiveWidget(template: string): boolean {
  for (const tag of walletTags(template)) {
    if (tag.name !== "div") continue;
    const classes = /\sclass\s*=\s*(["'])([^"']*)\1/i.exec(tag.attributes);
    if (classes && classes[2].split(/\s+/).includes("livetx-wrapper")) return true;
  }
  return false;
}

type WalletSource = { merchantId: string; currency: string };
export const walletScriptPath = "cdn.vefrop.com/mobile/wallet/app.js";

/** Distinguish an absent bootstrap from a configured wallet that must stay hidden. */
export function identifyWalletWithdrawalSource(html: string): WalletSource | "unavailable" | null {
  if (!html.includes(walletScriptPath)) return null;
  if (html.length > 4 * 1024 * 1024 || html.includes("liveStatURL")) return "unavailable";
  let foundSettings = false;
  for (const tag of walletTags(html)) {
    if (tag.name !== "script") continue;
    const script = tag.content;
    if (/^[ \t]*var (?:USER|CONFIG|MERCHANTID|THEME)[ \t]*=/m.test(script)) foundSettings = true;
    if (!walletLoader.test(script)) continue;
    if (tag.attributes.trim() !== "" || setting(script, "USER") !== null) return "unavailable";
    const rawId = setting(script, "MERCHANTID");
    const currency = setting(script, "CURRENCY");
    const config = setting(script, "CONFIG");
    const theme = setting(script, "THEME");
    if ((typeof rawId !== "number" && typeof rawId !== "string") || !/^[1-9]\d{0,11}$/.test(String(rawId))
      || typeof currency !== "string" || !currencies.has(currency) || !object(config) || !object(theme)
      || !enabledFlags.has(config.DisplayLiveTx)) return "unavailable";

    // The app selects a separate ranking endpoint when this nested setting is enabled.
    let settings: unknown = config.Config;
    if (typeof settings === "string") {
      try { settings = JSON.parse(settings); } catch { return "unavailable"; }
    }
    if (!object(settings) || !inactiveRanking.has(settings.LiveTxRanking)) return "unavailable";

    // Custom home layouts decide whether the live widget is actually visible.
    if (!object(theme.layout)) return "unavailable";
    const home = theme.layout.Home;
    if (home != null) {
      if (!object(home)) return "unavailable";
      const template = home.html;
      if (template != null && template !== "" && (typeof template !== "string" || !showsLiveWidget(template))) return "unavailable";
    }
    return { merchantId: String(rawId), currency };
  }
  return foundSettings ? "unavailable" : null;
}

export function discoverWalletWithdrawalSource(html: string): WalletSource | null {
  const source = identifyWalletWithdrawalSource(html);
  return source === "unavailable" ? null : source;
}

export function normalizedWithdrawalAmount(raw: unknown): string | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const match = /^-?(\d{1,13})(?:\.(\d{1,4}))?$/.exec(String(raw));
  if (!match) return null;
  const integer = match[1].replace(/^0+(?=\d)/, "");
  const fraction = (match[2] || "").replace(/0+$/, "").padEnd(2, "0");
  if (integer === "0" && !/[1-9]/.test(fraction)) return null;
  return integer + "." + fraction;
}

/** Keep only a short public game or studio label from its designated field. */
export function normalizedWithdrawalGame(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 128 || /[\p{Cc}\p{Cf}]/u.test(raw)) return null;
  const label = raw.normalize("NFC").trim().replace(/\s+/gu, " ");
  if (!label || label.length > 64 || !/\p{L}/u.test(label)
    || !/^[\p{L}\p{M}\p{N} &'’().+_-]+$/u.test(label)
    || /(?:\p{N}[ .()+-]*){7}/u.test(label) || /[\p{L}\p{N}][.][\p{L}]{2,}/u.test(label)
    || /^(?:unknown|n[.]?a[.]?|none|null|undefined|not (?:available|published)|pending|deposit|withdrawal)$/i.test(label)
    || /\b(?:member|username|player id|account|phone|mobile|e-?mail)\b/i.test(label)) return null;
  return label;
}

/** null means the source cannot be verified; [] is a successful, empty withdrawal list. */
export function parseWalletWithdrawals(body: string, currency: string): WithdrawalRecord[] | null {
  if (!currencies.has(currency) || body.length > 512 * 1024) return null;
  let result: unknown;
  try { result = JSON.parse(body); } catch { return null; }
  if (!object(result) || result.status !== "SUCCESS" || !object(result.data) || !Array.isArray(result.data.WITHDRAW)
    || result.data.WITHDRAW.length > 500) return null;

  const records = new Map<string, WithdrawalRecord>();
  for (const row of result.data.WITHDRAW) {
    // This widget uses its bucket as the transaction type. A new type, status
    // or other field could change the row's meaning and needs a reviewed adapter.
    if (!object(row) || Object.keys(row).some(field => !walletRowFields.has(field))) return null;
    const id = row.id;
    if ((typeof id !== "string" && !(typeof id === "number" && Number.isSafeInteger(id))) || !/^[1-9]\d{0,20}$/.test(String(id))) return null;
    const value = normalizedWithdrawalAmount(row.cash);
    if (!value) return null;
    const key = createHash("sha256").update("wallet-withdrawal:" + id).digest("hex");
    const previous = records.get(key);
    // The guest template renders WITHDRAW[i].site as the game beside WITHDRAW[i].cash.
    const label = normalizedWithdrawalGame(row.site);
    const game = label !== null && label.toLowerCase() !== normalizedWithdrawalGame(row.mobile)?.toLowerCase() ? label : null;
    if (previous && (previous.amount !== value || (previous.game && game && previous.game !== game))) return null;
    records.set(key, { key, amount: value, currency, occurredAt: null, game: game ?? previous?.game ?? null });
  }
  return [...records.values()];
}
