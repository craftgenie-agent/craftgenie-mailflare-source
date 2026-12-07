import { NextResponse } from "next/server";
import { eq, desc, and, or, count, isNull, isNotNull, inArray, lte, gt, notInArray, ne, sql, sum } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getDb } from "@/db";
import { messages, outboundJobs } from "@/db/schema";
import { getContactDisplayNameMap } from "@/lib/contacts/service";
import { getPartyDisplayName } from "@/lib/contacts/utils";
import { getFirstEmailAddressEntry, normalizeEmailAddress } from "@/lib/email/address";
import { getMailboxAccessLevel, hasMailboxPermission, listAccessibleMailboxes } from "@/lib/mailboxes/access";
import { tracksAccountIdentity } from "@/lib/profile/identity-utils";
import { buildSearchConditions } from "@/lib/search/conditions";
import { isSearchTimeoutError, runSearchQueries, SEARCH_TIMEOUT_MESSAGE } from "@/lib/search/timeout";
import { parseListCursor, nextListCursor, listFilters } from "@/lib/search/cursor";
import { getRequestTimeZone } from "@/lib/time/utils";
import { scheduledMessageCondition } from "@/lib/email/scheduled";
import { getMessageListColumns, loadConversationPage } from "./utils";
import type { ListMessage } from "./types";
import { getOpenCounts } from "@/lib/tracking/open-tracking";
import { summarizeNotesForRows } from "@/lib/notes/service";
import { isMissingTableError } from "@/lib/database-errors";
import { labelViewConditions, loadMessageLabels } from "@/lib/labels/service";
import type { LabelChip } from "@/lib/labels/types";
import { buildThreadParticipants } from "@/lib/messages/thread-participants";
import type { ThreadParticipantMember } from "@/lib/messages/thread-participants-types";

export async function GET(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) {
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	}

	const url = new URL(request.url);
	const direction = url.searchParams.get("direction");
	const mailboxId = url.searchParams.get("mailboxId");
	const folderId = url.searchParams.get("folderId");
	const status = url.searchParams.get("status");
	const query = url.searchParams.get("q")?.trim();
	const title = url.searchParams.get("title")?.trim();
	const read = url.searchParams.get("read");
	const starred = url.searchParams.get("starred");
	const snoozed = url.searchParams.get("snoozed");
	const scheduled = url.searchParams.get("scheduled");
	// CraftGenie fork (#6): the label view lists every message carrying a label, outside Trash and Spam.
	const labelId = url.searchParams.get("labelId");
	const limit = Math.min(Number(url.searchParams.get("limit") ?? 50), 100);
	const offset = Math.max(Number(url.searchParams.get("offset") ?? 0), 0);
	// Conversation view: one row per thread, represented by its newest message
	// that matches the filter. Drafts are never grouped.
	const groupByThread = url.searchParams.get("group") === "thread" && status !== "draft";
	// Keyset paging: a cursor is the previous page's last row, so a search never counts OFFSET rows.
	const cursor = groupByThread ? null : parseListCursor(url.searchParams.get("cursor"));
	const pageOffset = cursor ? 0 : offset;

	const db = getDb(env);
	const accessibleMailboxes = await listAccessibleMailboxes(db, user);
	const accessibleMailboxIds = accessibleMailboxes.map((mailbox) => mailbox.id);
	const conditions: SQL[] = [];
	if (mailboxId) {
		const mailbox = accessibleMailboxes.find((mailbox) => mailbox.id === mailboxId);
		// Reuse this request's authorization; retain the fallback for mailboxes
		// omitted by the list's domain join (for example, legacy orphaned rows).
		const canRead = mailbox
			? hasMailboxPermission(mailbox.permission, "read_only")
			: (await getMailboxAccessLevel(db, user, mailboxId))?.canRead;
		if (!canRead) {
			return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
		}
		conditions.push(eq(messages.mailboxId, mailboxId));
	} else if (accessibleMailboxIds.length > 0) {
		conditions.push(inArray(messages.mailboxId, accessibleMailboxIds));
	} else {
		conditions.push(eq(messages.userId, user.id));
	}
	if (direction === "inbound" || direction === "outbound") {
		conditions.push(eq(messages.direction, direction));
	}
	if (folderId) {
		conditions.push(eq(messages.folderId, folderId));
	}
	if (status) {
		conditions.push(eq(messages.status, status));
	}
	if (labelId) {
		conditions.push(...labelViewConditions(db, labelId, status));
	}
	// Composer templates are stored as messages but never listed.
	if (status !== "template") {
		conditions.push(ne(messages.status, "template"));
	}
	if (status === "received" && !folderId) {
		conditions.push(isNull(messages.folderId));
		conditions.push(or(isNull(messages.snoozedUntil), lte(messages.snoozedUntil, new Date()))!);
	}
	if (starred === "true") {
		conditions.push(eq(messages.starred, true));
	}
	if (snoozed === "true") {
		conditions.push(eq(messages.status, "received"));
		conditions.push(isNull(messages.folderId));
		conditions.push(gt(messages.snoozedUntil, new Date()));
	}
	if (scheduled === "true") {
		conditions.push(scheduledMessageCondition(db));
	}
	if (read === "read") {
		conditions.push(eq(messages.read, true));
	}
	if (read === "unread") {
		conditions.push(eq(messages.read, false));
	}
	if (query || title) {
		// Operators (from:, has:attachment, before:) and free text go through the
		// full-text index; `title` is the legacy subject filter and is folded in.
		conditions.push(...buildSearchConditions(title ? `${query ?? ""} subject:"${title}"` : query ?? "", getRequestTimeZone(request, user.timeZone)));
	}
	// The cursor bounds the page only; the total counts everything the filters match.
	const { total: totalWhere, page: where } = listFilters(and(...conditions), cursor);
	// Messages that were never threaded (older rows, drafts) stand alone.
	const threadKey = sql<string>`coalesce(${messages.threadId}, ${messages.id})`;

	// The list renders `snippet`. Bodies stay on the thread endpoint.
	const messageListColumns = getMessageListColumns();

	let total = 0;
	let rows: ListMessage[];
	// Which stored messages each visible row stands for, so acting on a
	// conversation row acts on the whole conversation within this folder.
	const threadMessageIds = new Map<string, string[]>();
	// Unread messages per conversation within this folder; the row's unread state
	// has to match what marking it read will actually change.
	const scopedThreadCounts = new Map<string, { total: number; unread: number }>();
	// The members of each visible conversation, for its participant line ("me, Ivan").
	const scopedMembers: Array<ThreadParticipantMember & { key: string; userId: string }> = [];
	if (groupByThread) {
		const page = await loadConversationPage({ db, where, offset, limit });
		total = page.total;
		rows = page.ids.length
			? await db.select(messageListColumns).from(messages).where(and(where, inArray(messages.id, page.ids)))
			: [];
		const rowById = new Map(rows.map((row) => [row.id, row]));
		rows = page.ids.map((id) => rowById.get(id)).filter((row): row is ListMessage => !!row);
		const keys = rows.map((row) => row.threadId ?? row.id);
		if (keys.length > 0) {
			const members = await db
				.select({
					id: messages.id,
					key: threadKey,
					read: messages.read,
					userId: messages.userId,
					direction: messages.direction,
					fromAddr: messages.fromAddr,
				})
				.from(messages)
				.where(and(where, inArray(threadKey, keys)))
				// Newest first, so a conversation's participant line is stable and recent.
				.orderBy(desc(messages.createdAt), desc(messages.id));
			for (const member of members) {
				const list = threadMessageIds.get(member.key) ?? [];
				list.push(member.id);
				threadMessageIds.set(member.key, list);
				scopedMembers.push(member);
				const counts = scopedThreadCounts.get(member.key) ?? { total: 0, unread: 0 };
				counts.total += 1;
				if (!member.read) counts.unread += 1;
				scopedThreadCounts.set(member.key, counts);
			}
		}
	} else {
		const totalsQuery = db.select({ total: count() }).from(messages).where(totalWhere);
		const pageQuery = db
			.select(messageListColumns)
			.from(messages)
			.where(where)
			.orderBy(desc(messages.createdAt), desc(messages.id))
			.limit(limit)
			.offset(pageOffset);
		try {
			// Search runs under a statement timeout (PostgreSQL), so one slow search cannot starve other accounts.
			const [totals, pageRows] = query || title ? await runSearchQueries<unknown>(db, [totalsQuery, pageQuery]) : await Promise.all([totalsQuery, pageQuery]);
			total = (totals as Array<{ total: number }>)[0]?.total ?? 0;
			rows = pageRows as ListMessage[];
		} catch (error) {
			if (isSearchTimeoutError(error)) return NextResponse.json({ error: SEARCH_TIMEOUT_MESSAGE, code: "SEARCH_TIMEOUT" }, { status: 400 });
			throw error;
		}
	}
	// Conversation sizes for the rows on this page, so the list can show "(3)"
	// next to a subject the way threaded clients do.
	const threadIds = Array.from(new Set(rows.map((row) => row.threadId).filter((id): id is string => !!id)));
	const scope = mailboxId
		? eq(messages.mailboxId, mailboxId)
		: accessibleMailboxIds.length > 0
			? inArray(messages.mailboxId, accessibleMailboxIds)
			: eq(messages.userId, user.id);
	// These enrichments depend only on the selected page, not on each other.
	const [countRows, jobs, openCounts, noteSummaries, contactMaps, labelsByMessage] = await Promise.all([
		threadIds.length > 0
			? db
				.select({
					threadId: messages.threadId,
					total: count(),
					unread: sum(sql`case when ${messages.read} then 0 else 1 end`),
				})
				.from(messages)
				.where(and(scope, inArray(messages.threadId, threadIds), isNotNull(messages.threadId), notInArray(messages.status, ["draft", "trash"])))
				.groupBy(messages.threadId)
			: [],
		scheduled === "true" && rows.length > 0
			? db
				.select({ messageId: outboundJobs.messageId, scheduledAt: outboundJobs.scheduledAt })
				.from(outboundJobs)
				.where(and(inArray(outboundJobs.messageId, rows.map((row) => row.id)), eq(outboundJobs.status, "queued"), isNotNull(outboundJobs.scheduledAt)))
			: [],
		getOpenCounts(env, rows.filter((row) => row.direction === "outbound").map((row) => row.id)),
		// Optional: a database without the notes migration has no notes to show.
		summarizeNotesForRows(db, rows).catch((error) => {
			if (isMissingTableError(error)) return new Map<string, { count: number; preview: string }>();
			throw error;
		}),
		Promise.all(
			Array.from(new Set([...rows.map((message) => message.userId), ...scopedMembers.map((member) => member.userId)])).map(async (userId) => [
				userId,
				await getContactDisplayNameMap(
					env,
					userId,
					[
						...rows
							.filter((message) => message.userId === userId)
							.flatMap((message) => [message.fromAddr, getFirstEmailAddressEntry(message.toAddr)]),
						...scopedMembers.filter((member) => member.userId === userId).map((member) => member.fromAddr),
					],
				),
			] as const),
		),
		// A conversation row shows the labels of every message it stands for.
		loadMessageLabels(db, rows.flatMap((row) => threadMessageIds.get(row.threadId ?? row.id) ?? [row.id])).catch((error) => {
			if (isMissingTableError(error)) return new Map<string, LabelChip[]>();
			throw error;
		}),
	]);
	const threadCounts = new Map<string, { total: number; unread: number }>();
	for (const row of countRows) {
		if (row.threadId) threadCounts.set(row.threadId, { total: row.total, unread: Number(row.unread ?? 0) });
	}
	const scheduledAtByMessageId = new Map<string, string>();
	for (const job of jobs) {
		if (job.messageId && job.scheduledAt) scheduledAtByMessageId.set(job.messageId, job.scheduledAt.toISOString());
	}
	const mailboxNameMap = new Map(
		accessibleMailboxes.map((mailbox) => [
			mailbox.id,
			mailbox.userId === user.id && tracksAccountIdentity(mailbox, user.email)
				? user.name
				: mailbox.displayName ?? mailbox.localPart,
		]),
	);
	const contactMapsByUserId = new Map(contactMaps);
	// A conversation row names its people, with "self" for messages the user sent.
	const membersByThread = new Map<string, ThreadParticipantMember[]>();
	for (const member of scopedMembers) {
		const list = membersByThread.get(member.key) ?? [];
		list.push({ direction: member.direction, fromAddr: member.fromAddr });
		membersByThread.set(member.key, list);
	}
	const threadParticipants = (key: string, userId: string) => {
		const contactMap = contactMapsByUserId.get(userId);
		return buildThreadParticipants(
			membersByThread.get(key) ?? [],
			(fromAddr) => getPartyDisplayName(fromAddr, contactMap?.get(normalizeEmailAddress(fromAddr))),
		);
	};
	const rowLabels = (ids: string[]) => {
		const seen = new Map<string, LabelChip>();
		for (const id of ids) for (const label of labelsByMessage.get(id) ?? []) seen.set(label.id, label);
		return [...seen.values()];
	};
	// How many of a conversation row's messages carry each label, so a partly labelled conversation is not shown as labelled.
	const rowLabelCounts = (ids: string[]) => {
		const counts: Record<string, number> = {};
		for (const id of ids) for (const label of labelsByMessage.get(id) ?? []) counts[label.id] = (counts[label.id] ?? 0) + 1;
		return counts;
	};
	// `Message.textBody`/`htmlBody` are optional on the wire type and the
	// reading pane loads them from /api/messages/[id]/thread, so they are
	// neither selected nor sent here.
	const enrichedRows = rows.map(({ rawR2Key: _rawR2Key, ...message }) => {
		const threadStats = message.threadId ? threadCounts.get(message.threadId) : undefined;
		const folderUnread = scopedThreadCounts.get(message.threadId ?? message.id)?.unread;
		const contactMap = contactMapsByUserId.get(message.userId);
		const accountName = message.mailboxId ? mailboxNameMap.get(message.mailboxId) : null;
		const firstTo = getFirstEmailAddressEntry(message.toAddr);
		return {
			...message,
			snippet: message.snippet,
			...(scheduledAtByMessageId.has(message.id) ? { scheduledAt: scheduledAtByMessageId.get(message.id) } : {}),
			...(openCounts.has(message.id) ? { openCount: openCounts.get(message.id) } : {}),
			...(noteSummaries.has(message.id) ? { noteCount: noteSummaries.get(message.id)!.count, notePreview: noteSummaries.get(message.id)!.preview } : {}),
			fromContactName:
				(message.direction === "outbound" ? accountName : null) ??
				getPartyDisplayName(message.fromAddr, contactMap?.get(normalizeEmailAddress(message.fromAddr))),
			toContactName: getPartyDisplayName(firstTo, contactMap?.get(normalizeEmailAddress(firstTo))),
			labels: rowLabels(groupByThread ? threadMessageIds.get(message.threadId ?? message.id) ?? [message.id] : [message.id]),
			threadCount: threadStats?.total || 1,
			threadUnread: (groupByThread ? folderUnread : threadStats?.unread) || 0,
			...(groupByThread
				? {
					threadMessageIds: threadMessageIds.get(message.threadId ?? message.id) ?? [message.id],
					labelCounts: rowLabelCounts(threadMessageIds.get(message.threadId ?? message.id) ?? [message.id]),
					threadParticipants: threadParticipants(message.threadId ?? message.id, message.userId),
				}
				: {}),
		};
	});

	const nextCursor = nextListCursor(rows, limit, groupByThread);
	return NextResponse.json({ messages: enrichedRows, total, limit, offset: pageOffset, grouped: groupByThread, nextCursor });
}
