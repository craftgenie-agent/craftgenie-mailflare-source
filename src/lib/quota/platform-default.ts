import { gigabytesToBytes } from "./quota-utils";

function positiveGigabytes(raw: string | undefined): number | null {
	const gb = Number(raw?.trim() || NaN);
	return Number.isFinite(gb) && gb > 0 ? gb : null;
}

/**
 * CraftGenie fork (#19, FORK.md "Our changes"): the storage quota of an installation that
 * has set no default of its own. A stored default (Admin → General) wins.
 *
 * `CG_USER_QUOTA_GB` is the quota the billing plan sells per user (10 or 30 GB). It wins
 * over the older `CG_DEFAULT_STORAGE_QUOTA_GB` so the plan's size is what a hosted instance
 * gets; that older setting remains the fallback. With neither set, an empty default is
 * unlimited, as upstream. Unset or invalid values are ignored. Read from process.env,
 * which both runtimes populate.
 */
export function installationDefaultQuota(storedBytes: number | null | undefined): number | null {
	if (storedBytes !== null && storedBytes !== undefined) return storedBytes;
	const billed = positiveGigabytes(process.env.CG_USER_QUOTA_GB);
	if (billed !== null) return gigabytesToBytes(billed);
	const legacy = positiveGigabytes(process.env.CG_DEFAULT_STORAGE_QUOTA_GB);
	return legacy === null ? null : gigabytesToBytes(legacy);
}
