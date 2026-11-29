import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { apiKeys, users } from "@/db/schema";
import { generateApiKey, parseScopes, scopesToJson } from "@/lib/api-keys";
import { ADMIN_API_KEY_SCOPES } from "@/lib/api/scopes";
import { newId } from "@/lib/ids";
import { writePrivateFile } from "./private-file";

const KEY_NAME = "instance-admin";

/**
 * CraftGenie fork (P1 item 6, ADR 010 1.3): the host needs one administrative API key at
 * first run to configure the instance (domains, accounts, storage) before a person signs
 * in. It is generated here, never printed, and written to a file only the host's user can
 * read. A scratch or restore instance opts out with `CG_DISABLE_ADMIN_API_KEY=on`.
 */
export function isAdminApiKeyDisabled(value: string | undefined = process.env.CG_DISABLE_ADMIN_API_KEY): boolean {
	return value?.trim().toLowerCase() === "on";
}

/** The key file: `CG_ADMIN_API_KEY_FILE`, else `<DATA_DIR>/admin-api-key`. */
export function adminApiKeyPath(dataDir: string, configured: string | undefined = process.env.CG_ADMIN_API_KEY_FILE): string {
	const path = configured?.trim();
	return path ? resolve(path) : join(dataDir, "admin-api-key");
}

/** Writes the secret with mode 0600 (the directory 0700), correcting loose permissions. */
export function writeAdminApiKeyFile(path: string, key: string): void {
	writePrivateFile(path, `${key}\n`);
}

function hasAdminScope(scopesJson: string): boolean {
	const scopes = parseScopes(scopesJson);
	return scopes.some((scope) => (ADMIN_API_KEY_SCOPES as readonly string[]).includes(scope));
}

export type AdminApiKeyResult =
	| { created: true; path: string }
	| { created: false; reason: "disabled" | "no-admin" | "exists" };

/**
 * Issues one admin key for the primary admin if none exists yet, and writes it to the
 * state directory. Idempotent: a second start sees the key and does nothing. The secret is
 * only in the returned `path`'s file; it is never returned, logged or put in a response.
 */
export async function ensureAdminApiKey(
	env: CloudflareEnv,
	input: { dataDir: string; path?: string; disabled?: boolean },
): Promise<AdminApiKeyResult> {
	if (input.disabled ?? isAdminApiKeyDisabled()) return { created: false, reason: "disabled" };
	const db = getDb(env);
	const [admin] = await db
		.select({ id: users.id })
		.from(users)
		.where(eq(users.isPrimaryAdmin, true))
		.limit(1);
	if (!admin) return { created: false, reason: "no-admin" };

	const existing = await db.select({ scopes: apiKeys.scopes }).from(apiKeys).where(eq(apiKeys.userId, admin.id));
	if (existing.some((row) => hasAdminScope(row.scopes))) return { created: false, reason: "exists" };

	const { fullKey, prefix, hash, sha256 } = await generateApiKey();
	const id = newId("key");
	await db.insert(apiKeys).values({
		id,
		kind: "legacy",
		userId: admin.id,
		name: KEY_NAME,
		prefix,
		keyHash: hash,
		keySha256: sha256,
		scopes: scopesToJson([...ADMIN_API_KEY_SCOPES]),
		mailboxScopeEnabled: false,
	});

	const path = input.path ?? adminApiKeyPath(input.dataDir);
	try {
		writeAdminApiKeyFile(path, fullKey);
	} catch (error) {
		// Without its file the key cannot be recovered, so leave no unusable key behind.
		await db.delete(apiKeys).where(eq(apiKeys.id, id)).catch(() => undefined);
		throw error;
	}
	return { created: true, path };
}
