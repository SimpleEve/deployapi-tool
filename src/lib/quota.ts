import type { UsageSnapshot } from "./models";

export const DEFAULT_QUOTA_PER_UNIT = 500_000;

export const quotaUnitsToUsd = (quota: number, quotaPerUnit = DEFAULT_QUOTA_PER_UNIT) =>
  Number((quota / quotaPerUnit).toFixed(2));

export const remainingUsdForUsage = (usage: UsageSnapshot): number | null =>
  usage.unlimitedQuota || usage.remainQuota === null
    ? null
    : quotaUnitsToUsd(usage.remainQuota, usage.quotaPerUnit);

export const usedUsdForUsage = (usage: UsageSnapshot) =>
  quotaUnitsToUsd(usage.usedQuota, usage.quotaPerUnit);

export const totalUsdForUsage = (usage: UsageSnapshot): number | null =>
  usage.unlimitedQuota || usage.remainQuota === null
    ? null
    : quotaUnitsToUsd(usage.usedQuota + usage.remainQuota, usage.quotaPerUnit);
