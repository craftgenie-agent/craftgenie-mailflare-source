import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { calendarEvents, domains, mailboxes, users } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import { sendEmail } from "@/lib/email/send";
import { getEmailAddress } from "@/lib/email/address";
import { getAuthorizedSenderAddress } from "@/lib/email/sender";
import { invitationTexts } from "@/lib/i18n/system-texts";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { createOrganizeRequest } from "@/lib/organize/requests";
import { quote } from "@/lib/organize/describe-utils";
import type { AppRequestHandler, OrganizeRequestPayload, PendingOrganizeResult } from "@/lib/organize/types";
import { normalizeTimeZone } from "@/lib/time/utils";
import { parseCalendarOccurrenceId } from "./recurrence";
import { runCalendarTool } from "./tools";
import { createCalendarInvitation } from "./utils";
import type { CalendarToolContext } from "./tool-types";

/**
 * Calendar invitations from the assistant and MCP (CraftGenie fork, #28). `create_event` with
 * `sendInvitations` and `update_events` with `sendUpdates` only propose the change: a pending
 * request (the #7 machinery in `src/lib/organize/requests.ts`) that the signed-in user approves in
 * the browser. Approval saves the event and sends the invitations with the sender the Calendar UI
 * uses (`sendCalendarInvitations`, from `POST`/`PATCH /api/calendar/events`).
 */

export type CalendarInvitationEvent = { id: string; title: string; description: string; location: string; startsAt: Date; endsAt: Date };

/** The email text of an invitation: the event's description, or a line naming the event. Shown before approval. */
export function invitationText(event: { title: string; description: string }, update = false): string {
	return event.description || (update ? `This event has been updated: ${event.title}.` : `You are invited to ${event.title}.`);
}

/** One invitation (or update) with the event's .ics attached, sent from `from` in `mailboxId` like any mail the user sends. */
export async function sendCalendarInvitation(env: CloudflareEnv, input: { userId: string; mailboxId: string; from: string; event: CalendarInvitationEvent; attendees: string[]; to: string; update?: boolean; locale?: string | null }) {
	const { event } = input;
	// Worded in the organiser's language (CraftGenie fork); English when the account has none.
	const texts = invitationTexts(input.locale);
	const file = createCalendarInvitation({ ...event, uid: event.id, organizer: input.from || undefined, attendees: input.attendees });
	return sendEmail(env, {
		userId: input.userId,
		mailboxId: input.mailboxId,
		from: input.from,
		to: input.to,
		subject: texts.subject(event.title, !!input.update),
		text: event.description || texts.text(event.title, !!input.update),
		attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content: file }],
	});
}

/** Every attendee's invitation; fails when one fails, as the Calendar UI's routes always did. */
export async function sendCalendarInvitations(env: CloudflareEnv, input: { userId: string; mailboxId: string; from: string; event: CalendarInvitationEvent; attendees: string[]; update?: boolean }) {
	const [owner] = await getDb(env).select({ locale: users.locale }).from(users).where(eq(users.id, input.userId)).limit(1);
	return Promise.all(input.attendees.map((to) => sendCalendarInvitation(env, { ...input, to, locale: owner?.locale })));
}

export function wantsCalendarInvitations(name: string, input: Record<string, unknown>): boolean {
	return (name === "create_event" && input.sendInvitations === true) || (name === "update_events" && input.sendUpdates === true);
}

const parseList = (value: string): string[] => {
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
};

function describeTime(startsAt: Date, endsAt: Date, timeZone: string): string {
	const day = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short", year: "numeric" });
	const time = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
	const sameDay = day.format(startsAt) === day.format(endsAt);
	return sameDay
		? `${day.format(startsAt)}, ${time.format(startsAt)}–${time.format(endsAt)} (${timeZone})`
		: `${day.format(startsAt)} ${time.format(startsAt)} – ${day.format(endsAt)} ${time.format(endsAt)} (${timeZone})`;
}

async function mailboxAddress(env: CloudflareEnv, mailboxId: string): Promise<string | null> {
	const [row] = await getDb(env).select({ localPart: mailboxes.localPart, hostname: domains.hostname }).from(mailboxes).innerJoin(domains, eq(domains.id, mailboxes.domainId)).where(eq(mailboxes.id, mailboxId)).limit(1);
	return row ? `${row.localPart}@${row.hostname}` : null;
}

/** The mailbox the invitations go out from: the assistant's mailbox, or one the MCP key was given. */
async function senderFor(context: CalendarToolContext, input: Record<string, unknown>): Promise<{ mailboxId: string; from: string }> {
	if (context.canSendInvitations === false) throw new Error("Sending invitations needs the Request send permission (mcp:request-send) on this key");
	const requested = typeof input.mailboxId === "string" && input.mailboxId ? input.mailboxId : null;
	let mailboxId: string | null;
	if (context.mailboxIds) {
		mailboxId = requested ?? (context.mailboxIds.length === 1 ? context.mailboxIds[0]! : null);
		if (!mailboxId) throw new Error("Pass mailboxId: the mailbox to send the invitations from");
		if (!context.mailboxIds.includes(mailboxId)) throw new Error("This key cannot send from that mailbox");
	} else {
		mailboxId = context.mailboxId ?? null;
		if (!mailboxId) throw new Error("Pass mailboxId: the mailbox to send the invitations from");
		if (requested && requested !== mailboxId) throw new Error("Invitations are sent from the mailbox the assistant is open on");
	}
	const access = await getMailboxAccessLevel(getDb(context.env), context.user, mailboxId);
	if (!access?.canSendOnBehalf) throw new Error("You cannot send from that mailbox");
	const from = typeof input.from === "string" && input.from.trim() ? input.from.trim() : await mailboxAddress(context.env, mailboxId);
	if (!from) throw new Error("Mailbox not found");
	// Throws when the address is not one this mailbox may send as.
	await getAuthorizedSenderAddress(context.env, { userId: context.user.id, mailboxId, from });
	// The bare address: the invitation file's ORGANIZER (and so its ATTENDEEs) needs one.
	return { mailboxId, from: getEmailAddress(from).toLowerCase() };
}

const SENDING_OPTIONS = new Set(["sendInvitations", "sendUpdates", "mailboxId", "from"]);

/**
 * The invitation file (`createCalendarInvitation`, shared with the Calendar UI) has no RRULE, so a
 * guest would get only the first meeting of a series; such invitations are refused rather than sent wrong.
 */
const REPEATING_REFUSED = "Invitations for repeating events are not supported yet (the guest would get only the first meeting). Create the event without sending invitations, or invite to one meeting.";

type EventRow = typeof calendarEvents.$inferSelect;

async function ownedEvents(context: { env: CloudflareEnv; user: SessionUser }, ids: string[]): Promise<EventRow[]> {
	const rows = await getDb(context.env).select().from(calendarEvents).where(and(eq(calendarEvents.userId, context.user.id), inArray(calendarEvents.id, ids)));
	return ids.map((id) => rows.find((row) => row.id === id)).filter((row): row is EventRow => !!row);
}

/**
 * What an approval must find unchanged. Contents, not only updatedAt: timestamps are whole seconds,
 * so a second write in the same second would otherwise pass for the event the user reviewed.
 */
const eventFingerprint = (row: EventRow) => JSON.stringify([
	row.title, row.description, row.location, row.attendees, row.startsAt.getTime(), row.endsAt.getTime(), row.timeZone, row.repeat, row.repeatDays,
	row.repeatUntil?.getTime() ?? null, row.excludedOccurrences, row.mailboxId, row.responseStatus, row.updatedAt.getTime(),
]);
const fingerprintOf = (rows: EventRow[]) => Object.fromEntries(rows.map((row) => [row.id, eventFingerprint(row)]));

type UpdateItem = { eventId: string; title?: string; description?: string; location?: string; startsAt?: string; endsAt?: string; timeZone?: string; repeat?: string; repeatDays?: number[]; attendees?: string[]; color?: string };

function describeUpdate(row: EventRow, item: UpdateItem): string {
	const zone = normalizeTimeZone(item.timeZone ?? row.timeZone);
	const startsAt = item.startsAt ? new Date(item.startsAt) : row.startsAt;
	const endsAt = item.endsAt ? new Date(item.endsAt) : row.endsAt;
	const changes = [
		item.title !== undefined && item.title !== row.title ? `title ${quote(item.title)}` : null,
		item.startsAt || item.endsAt || item.timeZone ? `time ${describeTime(startsAt, endsAt, zone)}` : null,
		item.location !== undefined && item.location !== row.location ? `location ${quote(item.location)}` : null,
		item.description !== undefined && item.description !== row.description ? "a new description" : null,
		item.repeat !== undefined && item.repeat !== row.repeat ? `repeats ${item.repeat}` : null,
		item.attendees ? `attendees ${item.attendees.join(", ") || "none"}` : null,
	].filter(Boolean);
	return `${quote(row.title)} (${describeTime(row.startsAt, row.endsAt, normalizeTimeZone(row.timeZone))}): ${changes.length ? changes.join("; ") : "no visible change"}`;
}

/** Records the change and its invitations as a pending request; nothing is saved or sent yet. */
export async function proposeCalendarInvitations(context: CalendarToolContext, name: "create_event" | "update_events", input: Record<string, unknown>): Promise<PendingOrganizeResult> {
	const sender = await senderFor(context, input);
	// The change itself, without the sending options, as the approved tool call will run it.
	const change = Object.fromEntries(Object.entries(input).filter(([key]) => !SENDING_OPTIONS.has(key)));
	const actor = context.actor ?? { kind: "assistant" as const };
	if (name === "create_event") {
		const attendees = (change.attendees as string[] | undefined) ?? [];
		if (!attendees.length) throw new Error("Add attendees to send invitations to");
		const startsAt = new Date(change.startsAt as string);
		const endsAt = new Date(change.endsAt as string);
		if (endsAt <= startsAt) throw new Error("Event end must be after its start");
		if (change.repeat && change.repeat !== "none") throw new Error(REPEATING_REFUSED);
		const timeZone = normalizeTimeZone((change.timeZone as string | undefined) ?? context.timeZone ?? context.user.timeZone);
		const summary = `Create the event ${quote(change.title as string)} on ${describeTime(startsAt, endsAt, timeZone)}${change.location ? ` at ${quote(change.location as string)}` : ""}, and email an invitation from ${sender.from} to ${attendees.join(", ")}.\n\nThe email to the guests says:\n${invitationText({ title: change.title as string, description: (change.description as string | undefined) ?? "" })}`;
		const payload: OrganizeRequestPayload = { calendar: { tool: "create_event", input: { ...change, timeZone }, from: sender.from } };
		return createOrganizeRequest(context.env, { user: context.user, mailboxId: sender.mailboxId, actor, kind: "calendar.create", payload, summary });
	}
	const updates = change.updates as UpdateItem[];
	const ids = updates.map((item) => item.eventId);
	if (new Set(ids).size !== ids.length || ids.some((value) => parseCalendarOccurrenceId(value))) throw new Error("Use unique series IDs for updates");
	const rows = await ownedEvents(context, ids);
	if (rows.length !== ids.length) throw new Error("Event not found");
	if (rows.some((row) => row.responseStatus)) throw new Error("Only events you organise can send updates; this one came from someone else's invitation");
	// Guests' calendars accept an update only from the organizer that invited them.
	const invitedFrom = rows.find((row) => row.mailboxId && row.mailboxId !== sender.mailboxId);
	if (invitedFrom) throw new Error(`This event's invitations went out from ${(await mailboxAddress(context.env, invitedFrom.mailboxId!)) ?? "another mailbox"}; send the update from that mailbox`);
	const recipients = new Set<string>();
	for (const [index, item] of updates.entries()) {
		const row = rows[index]!;
		if ((item.endsAt ? new Date(item.endsAt) : row.endsAt) <= (item.startsAt ? new Date(item.startsAt) : row.startsAt)) throw new Error("Event end must be after its start");
		if ((item.repeat ?? row.repeat) !== "none") throw new Error(REPEATING_REFUSED);
		for (const address of item.attendees ?? parseList(row.attendees)) recipients.add(address);
	}
	if (!recipients.size) throw new Error("These events have no attendees to send updates to");
	// The text each event's update email will carry, so the user approves exactly what is sent.
	const emails = updates.map((item, index) => {
		const row = rows[index]!;
		const title = item.title ?? row.title;
		return `The email to the guests about ${quote(title)} says:\n${invitationText({ title, description: item.description ?? row.description }, true)}`;
	});
	const summary = `Change ${rows.length === 1 ? "an event" : `${rows.length} events`}, and email the updated invitation from ${sender.from} to ${[...recipients].join(", ")}.\n${updates.map((item, index) => `- ${describeUpdate(rows[index]!, item)}`).join("\n")}\n\n${emails.join("\n\n")}`;
	const payload: OrganizeRequestPayload = { calendar: { tool: "update_events", input: { updates }, from: sender.from, fingerprint: fingerprintOf(rows) } };
	return createOrganizeRequest(context.env, { user: context.user, mailboxId: sender.mailboxId, actor, kind: "calendar.update", targetId: ids.length === 1 ? ids[0] : null, payload, summary });
}

/**
 * Runs an approved invitation request: re-checks the sender and, for updates, that no event changed
 * since the request; saves the change, then sends each invitation. The event stays saved when an
 * invitation fails, and `partial` says which ones did not go out.
 */
export const confirmCalendarRequest: AppRequestHandler = async (env, user, row, payload, audit) => {
	const request = payload.calendar;
	if (!request || !row.mailboxId) throw new Error("Unknown request");
	const mailboxId = row.mailboxId;
	if (!user.calendarEnabled) throw new Error("Calendar is disabled for this account");
	const access = await getMailboxAccessLevel(getDb(env), user, mailboxId);
	if (!access?.canSendOnBehalf) throw new Error("You cannot send from that mailbox");
	await getAuthorizedSenderAddress(env, { userId: user.id, mailboxId: mailboxId, from: request.from });
	const db = getDb(env);
	const context = { env, user, confirmed: true };
	let events: EventRow[];
	if (row.kind === "calendar.create") {
		const created = await runCalendarTool(context, "create_event", request.input) as { eventId: string };
		await db.update(calendarEvents).set({ mailboxId: mailboxId }).where(eq(calendarEvents.id, created.eventId));
		events = await ownedEvents(context, [created.eventId]);
		await audit("calendar.event.create", { eventId: created.eventId, title: events[0]?.title });
	} else if (row.kind === "calendar.update") {
		const ids = Object.keys(request.fingerprint ?? {});
		const current = await ownedEvents(context, ids);
		if (current.length !== ids.length || current.some((event) => eventFingerprint(event) !== request.fingerprint![event.id])) throw new Error("The event changed since this was requested; ask the assistant again");
		await runCalendarTool(context, "update_events", request.input);
		await db.update(calendarEvents).set({ mailboxId: mailboxId }).where(and(inArray(calendarEvents.id, ids), eq(calendarEvents.userId, user.id)));
		events = await ownedEvents(context, ids);
		await audit("calendar.event.update", { eventIds: ids });
	} else {
		throw new Error("Unknown request");
	}
	const update = row.kind === "calendar.update";
	const sent: string[] = [];
	const failed: { eventId: string; to: string; error: string }[] = [];
	for (const event of events) {
		const attendees = parseList(event.attendees);
		const outcomes = await Promise.allSettled(attendees.map((to) => sendCalendarInvitation(env, { userId: user.id, mailboxId: mailboxId, from: request.from, event, attendees, to, update, locale: user.locale })));
		outcomes.forEach((outcome, index) => {
			if (outcome.status === "fulfilled") sent.push(attendees[index]!);
			else failed.push({ eventId: event.id, to: attendees[index]!, error: outcome.reason instanceof Error ? outcome.reason.message : "Send failed" });
		});
	}
	await audit(update ? "calendar.invitations.update" : "calendar.invitations.send", { eventIds: events.map((event) => event.id), from: request.from, sent, failed: failed.map(({ to, error }) => ({ to, error })) });
	const partial = failed.length ? failed.map((item) => `${item.to}: ${item.error}`).join("; ").slice(0, 400) : null;
	return { result: { eventIds: events.map((event) => event.id), invited: sent, ...(failed.length ? { sendError: partial } : {}) }, partial };
};
