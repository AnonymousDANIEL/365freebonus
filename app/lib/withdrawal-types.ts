/** Public records contain only the amount, currency and an optional publisher timestamp. */
export type WithdrawalRecord = {
  key: string;
  amount: string;
  currency: string;
  occurredAt: number | null;
};

export type PublicWithdrawalItem = {
  id: string;
  brandName: string;
  brandSlug: string;
  logoUrl: string;
  amount: string;
  currency: string;
  occurredAt: number | null;
  checkedAt: number;
  stale: boolean;
};

export type PublicWithdrawalFeed = {
  items: PublicWithdrawalItem[];
  checkedAt: number | null;
  stale: boolean;
  restrictedSources?: number;
  lastAttemptAt?: number;
};

export type AdminWithdrawalSource = {
  brandId: string;
  brandName: string;
  brandUrl: string;
  customUrl: string | null;
  effectiveUrl: string;
  status: "pending" | "checking" | "ok" | "empty" | "unsupported" | "restricted" | "failed";
  checkedAt: number | null;
  recordCount: number;
};
