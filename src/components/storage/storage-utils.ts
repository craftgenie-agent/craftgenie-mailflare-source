import { authFetch } from "@/lib/auth/client";
import type { StorageQuotaOverride } from "@/lib/quota/quota-types";
import type { AccountStorage, StorageStatus } from "./storage-types";

export { formatStorageBytes, bytesToGigabytes, gigabytesToBytes } from "@/lib/quota/quota-utils";

async function readJson<T>(response: Response, fallback: string): Promise<T> {
	const data = (await response.json().catch(() => ({}))) as T & { error?: string };
	if (!response.ok) throw new Error(data.error ?? fallback);
	return data;
}

export async function fetchStorageStatus(): Promise<StorageStatus> {
	return readJson(await authFetch("/api/storage", { cache: "no-store", redirectOnUnauthorized: false }), "Could not load storage usage");
}

export async function fetchAccountStorage(accountId: string): Promise<AccountStorage> {
	return readJson(await authFetch(`/api/accounts/${accountId}/storage`, { cache: "no-store" }), "Could not load storage usage");
}

export async function saveAccountStorageQuota(accountId: string, storageQuotaBytes: StorageQuotaOverride): Promise<AccountStorage> {
	return readJson(await authFetch(`/api/accounts/${accountId}/storage`, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ storageQuotaBytes }),
	}), "Could not save the storage quota");
}
