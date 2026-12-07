import type { Message } from "@/hooks/types";
import { authFetch } from "@/lib/auth/client";
import { dispatchMessagesChanged } from "@/lib/messages/change-events";
import { markMessagesReadInCaches } from "@/hooks/utils";
import { getEmailDisplayName, normalizeEmailAddress, splitEmailAddressList } from "@/lib/email/address";
import { formatUserDate, getUserTimeZone, zonedDateFields } from "@/lib/time/utils";
import type { MailboxOption } from "@/components/mailbox-provider";
import type { EmailPageTitleInput } from "./types";
import type { MessageFolderConfig } from "./types";
import type { PageRange } from "./types";
import type { ThreadParticipant } from "@/lib/messages/thread-participants-types";
import { defaultTranslator, type Translator } from "@/lib/i18n/utils";
import type { PermanentDeleteFolder } from "@/app/api/messages/bulk/types";
import { throwIfDeleteSkipped } from "@/lib/messages/permanent-delete-utils";
import type { EmptyFolderResponse } from "@/app/api/messages/empty/types";

export type MessagePartyOptions = {
	currentAccountName?: string;
	t?: Translator;
	/** A list that can show both directions, such as a label, starred, archived or search view. */
	mixedDirections?: boolean;
	/** The signed-in user's addresses, so a sent message is recognised by its From address. */
	ownAddresses?: readonly string[];
};

/**
 * A message the user sent. Read from the message's own data, never its display
 * name: the stored direction, the Sent mailbox, or a From address that belongs
 * to one of the user's mailboxes and aliases.
 */
export function isMessageSentByMe(
	message: Pick<Message, "direction" | "status" | "fromAddr">,
	ownAddresses?: readonly string[],
): boolean {
	if (message.direction === "outbound") return true;
	if (message.status === "sent") return true;
	if (!ownAddresses?.length || !message.fromAddr) return false;
	const from = normalizeEmailAddress(message.fromAddr);
	if (!from) return false;
	return ownAddresses.some((address) => normalizeEmailAddress(address) === from);
}

/** Lists that can mix received and sent mail, where direction has to be shown. */
export function isMixedDirectionList(config: Pick<MessageFolderConfig, "folder" | "folderId" | "labelId">): boolean {
	if (config.labelId || config.folderId) return true;
	return config.folder === "starred" || config.folder === "snoozed" || config.folder === "archived" || config.folder === "trash" || config.folder === "spam";
}

/** A thread that contains both a message the user sent and one they received. */
export function isMixedThread(participants?: readonly ThreadParticipant[]): boolean {
	if (!participants?.length) return false;
	return participants.some((participant) => participant.self) && participants.some((participant) => !participant.self);
}

/** "me, Ivan": the Gmail-style participant line for a mixed conversation row. */
export function formatThreadParticipants(participants: readonly ThreadParticipant[], t: Translator = defaultTranslator): string {
	return participants.map((participant) => participant.self ? t("list.me") : participant.name).join(", ");
}

/**
 * The direction icon for a row in a mixed list, or null where the list has one
 * direction (Sent, Inbox) or the row is a conversation of both.
 */
export function getMessageDirection(
	message: Pick<Message, "direction" | "status" | "fromAddr" | "threadParticipants">,
	mixedDirections: boolean,
	ownAddresses?: readonly string[],
): "sent" | "received" | null {
	if (!mixedDirections) return null;
	if (message.status === "draft") return null;
	if (isMixedThread(message.threadParticipants)) return null;
	return isMessageSentByMe(message, ownAddresses) ? "sent" : "received";
}

export function getMessageParty(
	message: Message,
	folder: MessageFolderConfig["folder"],
	options: MessagePartyOptions = {},
) {
	const { currentAccountName, t = defaultTranslator, mixedDirections = false, ownAddresses } = options;
	if (folder === "drafts" || message.status === "draft") return t("list.draft");
	// Sent and Scheduled name the recipient, never the user; make the "To:" explicit
	// so the column reads the same as a sent row in a mixed list.
	if (folder === "sent" || folder === "scheduled") return t("list.toParty", { name: formatRecipientSummary(message.toAddr, message.toContactName, t) });

	const sentByMe = isMessageSentByMe(message, ownAddresses);
	// A conversation of both directions shows who is in it, like Gmail.
	if (mixedDirections && isMixedThread(message.threadParticipants)) {
		return formatThreadParticipants(message.threadParticipants!, t);
	}
	// Where the two directions are mixed, say where a sent message went instead of
	// naming the user, since both rows would otherwise read the same.
	if (mixedDirections && sentByMe) return t("list.toParty", { name: formatRecipientSummary(message.toAddr, message.toContactName, t) });
	if (sentByMe && currentAccountName) return currentAccountName;
	if (sentByMe) return formatRecipientSummary(message.toAddr, message.toContactName, t);
	return message.fromContactName ?? (message.fromAddr ? getEmailDisplayName(message.fromAddr) : t("list.unknownSender"));
}

/** "Maya Chen, +2" for a multi-recipient message, or just the one name. */
export function formatRecipientSummary(toAddr: string, firstContactName?: string | null, t: Translator = defaultTranslator): string {
	const entries = splitEmailAddressList(toAddr);
	if (entries.length === 0) return t("list.noRecipient");
	const first = firstContactName ?? getEmailDisplayName(entries[0]);
	return entries.length > 1 ? `${first}, +${entries.length - 1}` : first;
}

export function getMessagePartyClassName(message: Message, folder: MessageFolderConfig["folder"]) {
	if (folder === "drafts") return "truncate font-medium text-red-600";

	const unread = isMessageListRowUnread(message);
	return `truncate ${unread ? "font-bold text-neutral-900" : "text-neutral-800"}`;
}

/** A grouped row is read only after every message represented by it is read. */
export function isMessageListRowUnread(message: Message): boolean {
	if (message.threadMessageIds) return (message.threadUnread ?? 0) > 0;
	return message.direction === "inbound" && !message.read;
}

/** How many unread messages a read or unread action on this row would flip. */
export function getUnreadFlipCount(message: Message, readValue: boolean): number {
	if (message.threadMessageIds) {
		const unread = Math.min(message.threadUnread ?? 0, message.threadMessageIds.length);
		return readValue ? unread : message.threadMessageIds.length - unread;
	}
	if (message.direction !== "inbound") return 0;
	return message.read === readValue ? 0 : 1;
}

export function getMessagePreview(message: Message, folder: MessageFolderConfig["folder"], t: Translator = defaultTranslator) {
	if (folder === "drafts") return message.snippet || message.toAddr || t("list.noContent");
	return message.snippet || t("thread.noPreview");
}

export function formatMessageListTimestamp(createdAt: string, todayKey: string): string {
	const zone = getUserTimeZone();
	const date = zonedDateFields(new Date(createdAt), zone);
	if (date.toISOString().slice(0, 10) === todayKey) return formatUserDate(createdAt, { hour: "2-digit", minute: "2-digit" });
	if (date.getUTCFullYear().toString() === todayKey.slice(0, 4)) return formatUserDate(createdAt, { month: "short", day: "2-digit" });
	return formatUserDate(createdAt, { month: "short", day: "2-digit", year: "numeric" });
}

export function getPageRange(offset: number, count: number, total: number): PageRange {
	if (total === 0 || count === 0) return { start: 0, end: 0, total };

	return {
		start: offset + 1,
		end: Math.min(offset + count, total),
		total,
	};
}

export function getMailboxAddress(mailbox: Pick<MailboxOption, "localPart" | "hostname"> | null | undefined): string | null {
	if (!mailbox) return null;
	return `${mailbox.localPart}@${mailbox.hostname}`;
}

export function getEmailPageTitleCount(total: number, unread: number): number {
	return unread > 0 ? unread : total;
}

export function formatEmailPageTitle({ location, total, unread, emailAddress, inbox = location === "Inbox" }: EmailPageTitleInput): string {
	if (inbox) return unread > 0 ? `${location} (${unread})` : location;
	const count = getEmailPageTitleCount(total, unread);
	const suffix = emailAddress ? ` - ${emailAddress}` : "";
	return `${location} (${count})${suffix}`;
}

export async function runBulkMessageAction(messageIds: string[], action: string, notify = true, folderId?: string) {
	const response = await authFetch("/api/messages/bulk", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ messageIds, action, folderId }),
	});

	if (!response.ok) throw new Error(defaultTranslator("error.updateSelected"));
	await throwIfDeleteSkipped(response, action);
	const readChanged = action === "read" || action === "unread";
	if (readChanged) markMessagesReadInCaches(messageIds, action === "read");
	if (notify) {
		if (readChanged) dispatchMessagesChanged({ kind: "read", messageIds, read: action === "read" });
		else dispatchMessagesChanged();
	}
}

/**
 * Empty a mailbox's Trash or Spam. The API deletes in batches and reports what is
 * left, so keep calling until nothing remains (or a call stops making progress).
 */
export async function emptyMessageFolder(mailboxId: string, folder: PermanentDeleteFolder): Promise<number> {
	let deletedTotal = 0;
	for (;;) {
		const response = await authFetch("/api/messages/empty", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ mailboxId, folder }),
		});
		const data = (await response.json().catch(() => ({}))) as EmptyFolderResponse;
		if (!response.ok) throw new Error(data.error ?? defaultTranslator("error.emptyFolder"));
		deletedTotal += data.deleted ?? 0;
		if (!data.remaining || !data.deleted) break;
	}
	window.dispatchEvent(new Event("mailflare:messages-changed"));
	return deletedTotal;
}
