/** Internal parser output. Reference keys are scoped and hashed again before storage. */
export type WithdrawalRecord = {
  key: string;
  legacyKey?: string;
  game?: string | null;
  amount: string;
  currency: string;
  occurredAt: number | null;
};

export type PublicWithdrawalItem = {
  id: string;
  brandName: string;
  brandSlug: string;
  game: string | null;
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
  effectiveUrl: string | null;
  status: "unconfigured" | "pending" | "checking" | "ok" | "empty" | "unsupported" | "restricted" | "failed";
  checkedAt: number | null;
  verifiedAt: number | null;
  nextCheckAt: number | null;
  revision?: string;
  recentRecords: Pick<PublicWithdrawalItem, "id" | "amount" | "currency" | "game" | "occurredAt">[];
  recordCount: number;
};
