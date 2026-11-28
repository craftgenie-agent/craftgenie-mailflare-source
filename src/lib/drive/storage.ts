import { eq, sql } from "drizzle-orm";
import type { getDb } from "@/db";
import { driveItems } from "@/db/schema";

// The Drive-only cap is replaced by the CraftGenie storage quota (mail and Drive): src/lib/quota.

export async function getDriveStorageUsed(db: ReturnType<typeof getDb>, ownerId: string): Promise<number> {
	const [usage] = await db.select({ total: sql<number>`coalesce(sum(${driveItems.size}), 0)` }).from(driveItems).where(eq(driveItems.ownerId, ownerId));
	return Number(usage?.total ?? 0);
}
