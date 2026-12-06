import { fetchWithdrawalSource } from "./withdrawal-fetch";
import { identifyWalletWithdrawalSource, parseWalletWithdrawals, walletScriptPath } from "./withdrawal-parser";
import { parseHomepageWithdrawalWidget, parsePublicWithdrawalPage } from "./withdrawal-page";
import type { WithdrawalRecord } from "./withdrawal-types";

const DISCOVERY_MS = 5 * 60_000;
const MAX_DISCOVERIES = 256;
type Widget = { merchantId: string; currency: string; origin: string; expiresAt: number };

export class WithdrawalRegionRestrictedError extends Error {}

function regionDenial(body: string): boolean {
  if (body.length > 32_768) return false;
  const text = body.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return /^(?:this (?:site|website|service) is )?(?:not available|unavailable) in your (?:country|region)[.!]?$/i.test(text);
}

// Log transitions only. Use the public domain and a fixed diagnosis without paths, credentials or upstream bodies.
const recentStates = new Map<string, string>();
function reportSource(host: string, state: string) {
  if (recentStates.get(host) === state) return;
  if (recentStates.size >= MAX_DISCOVERIES && !recentStates.has(host)) recentStates.delete(recentStates.keys().next().value!);
  recentStates.set(host, state);
  console.info("Withdrawal source", host, state);
}

function brandPage(link: string): URL | null {
  try {
    const url = new URL(link);
    if (!["http:", "https:"].includes(url.protocol) || url.port || url.username || url.password) return null;
    // Some configured brand links still use http. Contact only the HTTPS version at the same host.
    url.protocol = "https:";
    url.hash = "";
    return url;
  } catch { return null; }
}

export function createWithdrawalReader(read = fetchWithdrawalSource, now = Date.now, report?: (host: string, state: string) => void) {
  const widgets = new Map<string, Widget>();
  return async function readWithdrawals(link: string): Promise<WithdrawalRecord[] | null> {
    const page = brandPage(link);
    if (!page) return null;
    let widget = widgets.get(page.href);
    if (!widget || widget.expiresAt <= now()) {
      widgets.delete(page.href);
      const home = await read(page.href).catch(error => {
        report?.(page.hostname, "source fetch failed");
        throw error;
      });
      if (new URL(home.url).origin !== page.origin) {
        report?.(page.hostname, "unsupported source document");
        return null;
      }
      if (regionDenial(home.text)) {
        const landing = new URL(home.url);
        report?.(page.hostname, landing.pathname === "/" && !landing.search
          ? "provider restricts this region on homepage" : "provider restricts this region on source page");
        throw new WithdrawalRegionRestrictedError("Withdrawal source restricts this region");
      }
      const html = ["text/html", "application/xhtml+xml"].includes(home.contentType);
      const detected = html ? identifyWalletWithdrawalSource(home.text) : null;
      if (detected === "unavailable") {
        report?.(page.hostname, "public withdrawal widget unavailable");
        return null;
      }
      if (!detected) {
        // A homepage can publish the rendered widget without its wallet configuration.
        const rows = html && home.text.includes(walletScriptPath)
          ? parseHomepageWithdrawalWidget(home.text) : parsePublicWithdrawalPage(home.text, home.contentType);
        if (rows === null) report?.(page.hostname, "public withdrawals not found");
        else report?.(page.hostname, rows.length ? "withdrawals available" : "verified empty");
        return rows;
      }
      // Keep only public widget metadata. The full provider page can exceed a megabyte.
      widget = { ...detected, origin: page.origin, expiresAt: now() + DISCOVERY_MS };
      if (widgets.size >= MAX_DISCOVERIES) widgets.delete(widgets.keys().next().value!);
      widgets.set(page.href, widget);
    }
    try {
      const url = new URL("/getLiveStat.php", widget.origin).href;
      const response = await read(url, { walletMerchantId: widget.merchantId });
      if (response.url !== url) throw new Error("Unexpected withdrawal widget response");
      if (regionDenial(response.text)) throw new WithdrawalRegionRestrictedError("Withdrawal source restricts this region");
      const withdrawals = parseWalletWithdrawals(response.text, widget.currency);
      if (withdrawals === null) throw new Error("Withdrawal feed format could not be verified");
      report?.(page.hostname, withdrawals.length ? "withdrawals available" : "verified empty");
      return withdrawals;
    } catch (error) {
      // Permissions, merchant or widget configuration can change. Rediscover before the next retry.
      widgets.delete(page.href);
      report?.(page.hostname, error instanceof WithdrawalRegionRestrictedError ? "provider restricts this region on withdrawal feed" : "withdrawal widget unavailable");
      throw error;
    }
  };
}

export const readBrandWithdrawals = createWithdrawalReader(fetchWithdrawalSource, Date.now, reportSource);
