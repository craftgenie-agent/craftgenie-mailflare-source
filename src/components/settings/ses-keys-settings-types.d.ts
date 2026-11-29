export type SesKeyListItem = {
	id: string;
	name: string;
	mailboxId: string;
	accessKeyId: string;
	allowedFrom: string[];
	createdAt: string;
	lastUsedAt: string | null;
};
