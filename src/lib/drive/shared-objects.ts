import { and, inArray, notInArray } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { driveItems, messageAttachments } from "@/db/schema";

const KEY_CHUNK = 90;

/** Rows about to be deleted along with their objects; they do not count as other users of a key. */
export type SharedObjectExclusions = {
	driveItemIds?: string[];
	attachmentIds?: string[];
};

/**
 * Saving an attachment that has its own object to Drive stores no second copy: the Drive item points
 * at the attachment's object. An object is therefore deleted only when neither a Drive item nor an attachment other
 * than the ones being removed still references it.
 */
export async function findReferencedKeys(
	db: AppDatabase,
	keys: (string | null)[],
	exclude: SharedObjectExclusions = {},
): Promise<Set<string>> {
	const referenced = new Set<string>();
	const unique = [...new Set(keys.filter((key): key is string => !!key))];
	for (let index = 0; index < unique.length; index += KEY_CHUNK) {
		const chunk = unique.slice(index, index + KEY_CHUNK);
		const itemRows = await db
			.select({ key: driveItems.r2Key })
			.from(driveItems)
			.where(and(inArray(driveItems.r2Key, chunk), ...(exclude.driveItemIds?.length ? [notInArray(driveItems.id, exclude.driveItemIds)] : [])));
		const attachmentRows = await db
			.select({ key: messageAttachments.r2Key })
			.from(messageAttachments)
			.where(and(inArray(messageAttachments.r2Key, chunk), ...(exclude.attachmentIds?.length ? [notInArray(messageAttachments.id, exclude.attachmentIds)] : [])));
		for (const row of [...itemRows, ...attachmentRows]) if (row.key) referenced.add(row.key);
	}
	return referenced;
}

/**
 * Deletes the objects no remaining row references. Returns the keys it deleted. A null key is an
 * attachment kept inside its message's original MIME (CraftGenie fork): it has no object of its own.
 */
export async function deleteUnreferencedObjects(
	env: CloudflareEnv,
	db: AppDatabase,
	keys: (string | null)[],
	exclude: SharedObjectExclusions = {},
): Promise<string[]> {
	const unique = [...new Set(keys.filter((key): key is string => !!key))];
	if (unique.length === 0) return [];
	const referenced = await findReferencedKeys(db, unique, exclude);
	const deletable = unique.filter((key) => !referenced.has(key));
	for (let index = 0; index < deletable.length; index += 500) await env.BUCKET.delete(deletable.slice(index, index + 500));
	return deletable;
}
