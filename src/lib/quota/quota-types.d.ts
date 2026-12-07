/** Warning levels in percent of the quota; 0 is below the first warning. */
export type QuotaLevel = 0 | 80 | 95 | 100;

export type StorageUsage = {
	/** Every message in mailboxes the user owns, once: its original MIME size, or its bodies and attachments when it has none. */
	mail: number;
	/** Drive files the user owns. */
	drive: number;
	total: number;
};

export type StorageStatus = StorageUsage & {
	/** Bytes, or null for unlimited. */
	quota: number | null;
	/** Whole percent of the quota in use, or null for unlimited. */
	percent: number | null;
	level: QuotaLevel;
};

/** A per-account override: bytes, null for unlimited, or "default" to follow the installation default. */
export type StorageQuotaOverride = number | null | "default";
