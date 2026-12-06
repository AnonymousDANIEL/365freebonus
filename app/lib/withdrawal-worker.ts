import { WithdrawalRetryAfterError } from "./withdrawal-fetch";
import { readBrandWithdrawals, WithdrawalRegionRestrictedError } from "./withdrawal-source";
import { claimWithdrawalSources, finishWithdrawalCheck, publishElapsedWithdrawalChanges, getWithdrawalSourceCoverage, type WithdrawalClaim } from "./withdrawal-store";

const runtime = globalThis as typeof globalThis & { brandWithdrawalWorkerStarted?: boolean };
const PARALLEL_SOURCES = 2;

export function startWithdrawalWorker(onTick?: () => void) {
  if (runtime.brandWithdrawalWorkerStarted) return;
  runtime.brandWithdrawalWorkerStarted = true;
  try {
    const { configured, published } = getWithdrawalSourceCoverage();
    console.info("Withdrawal sources configured", configured, "of", published, "published brands");
  } catch { /* Discovery and retries continue independently of this startup diagnostic. */ }
  let active = 0;
  let storeErrorReported = false;
  function reportStoreError() {
    if (!storeErrorReported) console.error("Withdrawal feed could not update its local snapshots.");
    storeErrorReported = true;
  }
  async function refresh(claim: WithdrawalClaim) {
    try {
      const records = await readBrandWithdrawals(claim.url);
      finishWithdrawalCheck(claim, records ?? "unsupported");
    } catch (error) {
      try { finishWithdrawalCheck(claim, error instanceof WithdrawalRegionRestrictedError ? "region-restricted"
        : error instanceof WithdrawalRetryAfterError ? { retryAfterAt: error.retryAfterAt } : "failed"); }
      catch { reportStoreError(); }
    } finally {
      active--;
      // During a large rotation, fill the freed slot without waiting an extra polling interval for each brand.
      setImmediate(tick).unref();
    }
  }
  function tick() {
    try {
      onTick?.();
      publishElapsedWithdrawalChanges();
      if (active >= PARALLEL_SOURCES) return;
      for (const claim of claimWithdrawalSources(PARALLEL_SOURCES - active)) {
        active++;
        void refresh(claim);
      }
      storeErrorReported = false;
    } catch { reportStoreError(); }
  }
  tick();
  setInterval(tick, 5000).unref();
}
