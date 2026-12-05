import { fetchWithdrawalSource } from "./withdrawal-fetch";
import { discoverWalletWithdrawalSource, parseWalletWithdrawals } from "./withdrawal-parser";
import type { WithdrawalRecord } from "./withdrawal-types";

const DISCOVERY_MS = 5 * 60_000;
const MAX_DISCOVERIES = 256;
type Widget = { merchantId: string; currency: string; origin: string; expiresAt: number };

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

export function createWithdrawalReader(read = fetchWithdrawalSource, now = Date.now) {
  const widgets = new Map<string, Widget>();
  return async function readWithdrawals(link: string): Promise<WithdrawalRecord[] | null> {
    const page = brandPage(link);
    if (!page) return null;
    let widget = widgets.get(page.href);
    if (!widget || widget.expiresAt <= now()) {
      widgets.delete(page.href);
      const home = await read(page.href);
      if (new URL(home.url).origin !== page.origin ||
        !["text/html", "application/xhtml+xml"].includes(home.contentType)) return null;
      const detected = discoverWalletWithdrawalSource(home.text);
      if (!detected) return null;
      // Keep only public widget metadata. The full provider page can exceed a megabyte.
      widget = { ...detected, origin: page.origin, expiresAt: now() + DISCOVERY_MS };
      if (widgets.size >= MAX_DISCOVERIES) widgets.delete(widgets.keys().next().value!);
      widgets.set(page.href, widget);
    }
    try {
      const url = new URL("/getLiveStat.php", widget.origin).href;
      const response = await read(url, { walletMerchantId: widget.merchantId });
      if (response.url !== url) throw new Error("Unexpected withdrawal widget response");
      const withdrawals = parseWalletWithdrawals(response.text, widget.currency);
      if (withdrawals === null) throw new Error("Withdrawal feed format could not be verified");
      return withdrawals;
    } catch (error) {
      // Permissions, merchant or widget configuration can change. Rediscover before the next retry.
      widgets.delete(page.href);
      throw error;
    }
  };
}

export const readBrandWithdrawals = createWithdrawalReader();
