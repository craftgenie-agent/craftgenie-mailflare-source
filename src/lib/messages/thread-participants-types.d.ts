/** One person in a conversation row: the signed-in user, or someone whose mail is in it. */
export type ThreadParticipant =
	| { self: true; name: null }
	| { self: false; name: string };

/** The fields of a stored thread member the participant summary needs. */
export type ThreadParticipantMember = {
	direction: string;
	fromAddr: string;
};
