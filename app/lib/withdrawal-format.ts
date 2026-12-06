// Format the display value only. The source amount stays intact in storage and the API.
export function formatWithdrawalAmount(amount: string): string {
  const parts = /^(\d{1,20})(?:\.(\d{1,8}))?$/.exec(amount);
  if (!parts) return '—';
  const fraction = (parts[2] ?? '').padEnd(3, '0');
  // Round in decimal so large amounts and values such as 1.005 keep their exact cents.
  const cents = BigInt(parts[1] + fraction.slice(0, 2)) + BigInt(fraction[2] >= '5' ? 1 : 0);
  const digits = cents.toString().padStart(3, '0');
  return digits.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + digits.slice(-2);
}
