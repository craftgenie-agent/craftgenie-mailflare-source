import type { SesLimits } from "./types";

export const DEFAULT_MAX_24_HOUR_SEND = 2000;
export const DEFAULT_MAX_SEND_RATE = 5;

function positive(value: string | undefined, fallback: number): number {
	const parsed = Number(value?.trim() || NaN);
	return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/**
 * Installation settings, read from the environment like the fork's other CG_* settings (Workers
 * populate process.env from vars):
 * - CG_SES_ENCRYPTION_KEY: the secret the stored key secrets are encrypted with (crypto.ts).
 * - CG_SES_MAX_24H_SEND, CG_SES_MAX_SEND_RATE: per-account limits across all its SES keys.
 * - CG_SES_HOSTNAMES: comma-separated hosts served entirely by the door, at the root path.
 */
export function sesDoorSettings(source: Record<string, string | undefined> = process.env) {
	const limits: SesLimits = {
		max24HourSend: positive(source.CG_SES_MAX_24H_SEND, DEFAULT_MAX_24_HOUR_SEND),
		maxSendRate: positive(source.CG_SES_MAX_SEND_RATE, DEFAULT_MAX_SEND_RATE),
	};
	const hostnames = (source.CG_SES_HOSTNAMES ?? "").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
	return { encryptionKey: source.CG_SES_ENCRYPTION_KEY?.trim() || null, limits, hostnames };
}

/** The door's path prefix on any host. */
export const SES_PATH_PREFIX = "/ses";

/**
 * Where a request enters the door, as the prefix to strip before routing: "" on a dedicated SES host,
 * "/ses" under the prefix, null for every other request (the app handles it).
 */
export function sesDoorBasePath(pathname: string, host: string | null | undefined, hostnames: string[] = sesDoorSettings().hostnames): string | null {
	const name = (host ?? "").trim().toLowerCase().replace(/:\d+$/, "");
	if (name && hostnames.includes(name)) return "";
	if (pathname === SES_PATH_PREFIX || pathname.startsWith(`${SES_PATH_PREFIX}/`)) return SES_PATH_PREFIX;
	return null;
}
