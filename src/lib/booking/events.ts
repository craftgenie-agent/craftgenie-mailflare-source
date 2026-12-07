import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { bookingEvents } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import { isUniqueConstraintError } from "@/lib/database-errors";
import { getLicenseEntitlements } from "@/lib/licenses/service";
import { ConfirmationTemplatesUnavailableError, saveConfirmationTemplate, withConfirmationTemplates } from "./confirmation-templates";
import type { BookingConfirmationTemplate } from "./confirmation-utils";
import { parseBookingHostIds, validBookingHostIds } from "./hosts";
import type { BookingEventInput, BookingEventRecord } from "./types";
import { parseBookingTimeRanges, parseBookingWeekdays } from "./utils";

/**
 * Booking events as a library (CraftGenie fork, #28): the update `PATCH /api/booking/[eventId]`
 * did inline, so the route and the assistant's approved changes save the same way.
 */

export type BookingEventRow = typeof bookingEvents.$inferSelect;

/** A stored booking event with its JSON columns read, as availability and the public page use it. */
export function toBookingEventRecord(row: BookingEventRow): BookingEventRecord & { slug: string; updatedAt: Date } {
	return {
		...row,
		hostIds: parseBookingHostIds(row.hostIds, row.userId),
		weekdays: parseBookingWeekdays(row.weekdays),
		timeRanges: parseBookingTimeRanges(row.timeRanges, { startTime: row.startTime, endTime: row.endTime }),
	};
}

export async function getOwnBookingEvent(env: CloudflareEnv, userId: string, eventId: string): Promise<BookingEventRow | null> {
	const [row] = await getDb(env).select().from(bookingEvents).where(and(eq(bookingEvents.id, eventId), eq(bookingEvents.userId, userId))).limit(1);
	return row ?? null;
}

export async function listOwnBookingEvents(env: CloudflareEnv, userId: string): Promise<BookingEventRow[]> {
	return getDb(env).select().from(bookingEvents).where(eq(bookingEvents.userId, userId)).orderBy(bookingEvents.createdAt);
}

export async function canManageBookingHosts(env: CloudflareEnv, user: Pick<SessionUser, "role">): Promise<boolean> {
	return user.role === "admin" && (await getLicenseEntitlements(env)).canShareMailboxes;
}

export type BookingEventUpdate =
	| { ok: true; event: Awaited<ReturnType<typeof withConfirmationTemplates<BookingEventRow>>>[number] }
	| { ok: false; status: 400 | 404 | 409; error: string };

/** Saves a user's booking event (validated input) and, when given, its confirmation email. */
export async function updateBookingEvent(env: CloudflareEnv, user: SessionUser, eventId: string, input: BookingEventInput, confirmation?: BookingConfirmationTemplate): Promise<BookingEventUpdate> {
	const db = getDb(env);
	const hostIds = await validBookingHostIds(db, user.id, input.hostIds, await canManageBookingHosts(env, user));
	if (!hostIds) return { ok: false, status: 400, error: "Choose users from the host list." };
	const [taken] = await db.select({ id: bookingEvents.id }).from(bookingEvents).where(and(eq(bookingEvents.userId, user.id), eq(bookingEvents.slug, input.slug))).limit(1);
	if (taken && taken.id !== eventId) return { ok: false, status: 409, error: "This event link is already in use." };
	try {
		const [event] = await db.update(bookingEvents).set({ ...input, hostIds: JSON.stringify(hostIds), weekdays: JSON.stringify(input.weekdays), timeRanges: JSON.stringify(input.timeRanges), updatedAt: new Date() }).where(and(eq(bookingEvents.id, eventId), eq(bookingEvents.userId, user.id))).returning();
		if (!event) return { ok: false, status: 404, error: "Booking event not found" };
		if (confirmation) await saveConfirmationTemplate(db, event.id, confirmation);
		const [saved] = await withConfirmationTemplates(db, [event]);
		return { ok: true, event: saved };
	} catch (error) {
		if (isUniqueConstraintError(error)) return { ok: false, status: 409, error: "This event link is already in use." };
		if (error instanceof ConfirmationTemplatesUnavailableError) return { ok: false, status: 409, error: error.message };
		throw error;
	}
}
