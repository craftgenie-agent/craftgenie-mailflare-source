import type { AttachmentContent } from "@/lib/email/attachment-types";

/** `v1` is the Query API (form-encoded, XML answers); `v2` is SESv2 (REST/JSON). */
export type SesApi = "v1" | "v2";

/** A send request after parsing either API, in the shape the normal send path takes. */
export type SesMessage = {
	/** The From header recipients see. */
	from: string;
	/** The sending identity a raw request names besides its From header (Source, FromEmailAddress). */
	source?: string;
	to: string[];
	cc: string[];
	bcc: string[];
	subject: string;
	text?: string;
	html?: string;
	headers: Record<string, string>;
	attachments: AttachmentContent[];
	inReplyTo?: string | null;
	references?: string[];
};

export type SesOperation =
	| { api: SesApi; kind: "send"; action: "SendEmail" | "SendRawEmail"; message: SesMessage }
	| { api: SesApi; kind: "quota"; action: "GetSendQuota" | "GetAccount" };

/** What a verified signature proves: the key, and the scope the client signed for. */
export type SesSignatureCheck = { accessKeyId: string; region: string; signature: string };

export type SesLimits = { maxSendRate: number; max24HourSend: number };

export type SesKeyRecord = {
	id: string;
	userId: string;
	mailboxId: string;
	name: string;
	accessKeyId: string;
	allowedFrom: string[];
	createdAt: Date;
	lastUsedAt: Date | null;
};

export type SesDoorOptions = {
	/** Test hook: the clock for the signature window and the sending limits. */
	now?: () => Date;
};
