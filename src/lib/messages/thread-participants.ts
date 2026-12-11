import { getEmailDisplayName, normalizeEmailAddress } from "@/lib/email/address";
import type { ThreadParticipant, ThreadParticipantMember } from "./thread-participants-types";

/**
 * The people a conversation row stands for, the way Gmail labels a thread
 * ("me, Ivan"). Messages the user sent mark the row with `self`; their From
 * address is not a participant, because the row already says who it was sent
 * to elsewhere. Other senders are named once, by address.
 */
export function buildThreadParticipants(
	members: readonly ThreadParticipantMember[],
	displayNameFor: (fromAddr: string) => string | null = () => null,
): ThreadParticipant[] {
	let hasSelf = false;
	const others: string[] = [];
	const seen = new Set<string>();

	for (const member of members) {
		if (member.direction === "outbound") {
			hasSelf = true;
			continue;
		}
		const key = normalizeEmailAddress(member.fromAddr);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		others.push(displayNameFor(member.fromAddr)?.trim() || getEmailDisplayName(member.fromAddr));
	}

	// "me" first, then the other people in the order the thread query returned them
	// (newest first), so the row reads like a conversation. Do not sort by name:
	// collation differs between Node builds and would make the order unstable.
	const participants: ThreadParticipant[] = [];
	if (hasSelf) participants.push({ self: true, name: null });
	for (const name of others) participants.push({ self: false, name });
	return participants;
}
