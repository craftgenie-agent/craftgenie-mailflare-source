export type OrganizeReviewData = {
	id: string;
	status: "pending" | "processing" | "approved" | "rejected" | "expired" | "failed";
	kind: string;
	summary: string;
	actor: string;
	mailboxAddress: string | null;
	applyToExisting: boolean;
	matchCount: number | null;
	sample: { id: string; subject: string; from: string; receivedAt: string }[];
	error: string | null;
	expiresAt: string;
};
