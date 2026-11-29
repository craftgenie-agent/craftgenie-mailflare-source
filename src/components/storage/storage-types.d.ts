import type { StorageQuotaOverride, StorageStatus } from "@/lib/quota/quota-types";

export type { StorageStatus };

export type AccountStorage = StorageStatus & {
	override: StorageQuotaOverride;
	/** The installation default in bytes, or null for unlimited. */
	defaultQuota: number | null;
	/** Whether the signed-in admin may change the quota (primary admin only). */
	editable: boolean;
};
