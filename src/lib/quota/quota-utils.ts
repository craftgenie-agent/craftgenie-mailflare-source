import { z } from "zod";
import type { QuotaLevel, StorageQuotaOverride } from "./quota-types";

export const QUOTA_WARNING_LEVELS = [80, 95, 100] as const;

/** The SMTP reply and Cloudflare reject reason for a recipient whose owner is over quota. */
export const MAILBOX_FULL = "Mailbox full";
/** RFC 3463 5.2.2: mailbox full. */
export const MAILBOX_FULL_STATUS = "5.2.2";

export const GIB = 1024 ** 3;

/** The highest warning level `used` has reached; an unlimited quota never warns. */
export function quotaLevel(used: number, quota: number | null): QuotaLevel {
	if (quota === null) return 0;
	if (used >= quota) return 100;
	const ratio = used / quota;
	if (ratio >= 0.95) return 95;
	if (ratio >= 0.8) return 80;
	return 0;
}

export function quotaPercent(used: number, quota: number | null): number | null {
	if (quota === null) return null;
	if (quota <= 0) return 100;
	return Math.floor((used / quota) * 100);
}

/** The account override when it has one, else the installation default. */
export function effectiveQuota(defaultBytes: number | null | undefined, account: { storageQuotaOverride: boolean; storageQuotaBytes: number | null } | undefined): number | null {
	if (account?.storageQuotaOverride) return account.storageQuotaBytes ?? null;
	return defaultBytes ?? null;
}

/** Column values for an account override. */
export function overrideColumns(value: StorageQuotaOverride): { storageQuotaOverride: boolean; storageQuotaBytes: number | null } {
	return value === "default" ? { storageQuotaOverride: false, storageQuotaBytes: null } : { storageQuotaOverride: true, storageQuotaBytes: value };
}

/** Bytes as a short human-readable size (binary units, as Drive shows them). */
export function formatStorageBytes(bytes: number): string {
	const units = ["B", "KB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${unit === 0 ? value : value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

/** GB as entered by an admin, to whole bytes. */
export function gigabytesToBytes(gb: number): number {
	return Math.round(gb * GIB);
}

export function bytesToGigabytes(bytes: number | null): number | null {
	return bytes === null ? null : Math.round((bytes / GIB) * 100) / 100;
}

/** A quota override in an API body: bytes, null for unlimited, or "default". */
export const storageQuotaOverrideSchema = z.union([z.literal("default"), z.null(), z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)]);
