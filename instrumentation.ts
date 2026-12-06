export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  const { startTelegramPromotionWorker } = await import("./app/lib/telegram-promotions");
  startTelegramPromotionWorker();
  const { startWithdrawalWorker } = await import("./app/lib/withdrawal-worker");
  const manifest = process.env.WITHDRAWAL_SOURCE_IMPORT;
  if (manifest) {
    try {
      const { getSqlite } = await import("./app/lib/sqlite");
      const { getWithdrawalSourceCoverage } = await import("./app/lib/withdrawal-store");
      const { applyWithdrawalSourceImport } = await import("./app/lib/withdrawal-source-import");
      getWithdrawalSourceCoverage(); // Ensure source invalidation triggers are installed before updates.
      const result = applyWithdrawalSourceImport(getSqlite(), manifest);
      console.info("Withdrawal settings import", result.status, "total", result.total, "changed", result.changed, "unchanged", result.unchanged);
    } catch { console.error("Withdrawal settings import failed. Existing settings were retained."); }
  }
  startWithdrawalWorker();
}
