import { decodeBase64Content } from "@/lib/email/attachments";
import { getEmailAddressList, joinEmailAddressList, splitEmailAddressList } from "@/lib/email/address";
import { MimeLimitError, parseRawMime } from "@/lib/email/parse";
import type { AttachmentContent } from "@/lib/email/attachment-types";
import { sesErrors } from "./errors";
import type { SesApi, SesMessage, SesOperation } from "./types";

/**
 * Headers a sender may set besides the ones the send path writes itself. Everything structural (From,
 * To, Date, Message-ID, MIME and DKIM headers) is the send path's job, so other names are left out.
 */
const PASSED_HEADER = /^(x-[a-z0-9-]+|list-unsubscribe|list-unsubscribe-post|list-id|list-help|list-subscribe|list-owner|list-archive|precedence|auto-submitted)$/i;
/** Our own trace headers are never taken from a client. */
const OWN_HEADER = /^x-(mailflare|craftgenie)-/i;

/** The part of the path after the door's prefix: `/v2/email/outbound-emails`, or `/` for the Query API. */
export function routeOperation(method: string, path: string, contentType: string): { api: SesApi; name: string } | null {
	const route = path.replace(/\/+$/, "") || "/";
	if (method === "POST" && route === "/v2/email/outbound-emails") return { api: "v2", name: "SendEmail" };
	if (method === "GET" && route === "/v2/email/account") return { api: "v2", name: "GetAccount" };
	if (method === "POST" && route === "/" && contentType.toLowerCase().startsWith("application/x-www-form-urlencoded")) return { api: "v1", name: "query" };
	if (route.startsWith("/v2/")) return { api: "v2", name: "unknown" };
	return route === "/" ? { api: "v1", name: "unknown" } : null;
}

function base64Bytes(value: unknown, field: string): ArrayBuffer {
	if (typeof value !== "string" || !value) throw sesErrors.badRequest(`${field} must be base64 data.`);
	try {
		return decodeBase64Content(value);
	} catch {
		throw sesErrors.badRequest(`${field} is not valid base64.`);
	}
}

function stringList(value: unknown, field: string): string[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw sesErrors.badRequest(`${field} must be a list of addresses.`);
	return value as string[];
}

function passedHeaders(entries: Array<[string, string]>): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const [name, value] of entries) {
		if (!PASSED_HEADER.test(name) || OWN_HEADER.test(name) || /[\r\n]/.test(value)) continue;
		headers[name] = value.trim();
	}
	return headers;
}

function withReplyTo(headers: Record<string, string>, replyTo: string[]): Record<string, string> {
	const list = replyTo.flatMap((entry) => getEmailAddressList(entry).length ? [entry.trim()] : []);
	return list.length ? { ...headers, "Reply-To": joinEmailAddressList(list) } : headers;
}

/**
 * Who receives a raw message. SES treats an explicit destination list as the envelope and the headers
 * as what is shown, so a header recipient outside that list is not sent to, and a listed address that no
 * header shows is a blind copy. Without a list the headers decide, Bcc included.
 */
function rawRecipients(header: { to: string[]; cc: string[]; bcc: string[] }, envelope: string[]) {
	if (!envelope.length) return header;
	const wanted = new Set(envelope.flatMap((entry) => getEmailAddressList(entry)));
	const keep = (list: string[]) => list.filter((entry) => getEmailAddressList(entry).some((address) => wanted.has(address)));
	const to = keep(header.to);
	const cc = keep(header.cc);
	const shown = new Set([...to, ...cc].flatMap((entry) => getEmailAddressList(entry)));
	const bcc = [...wanted].filter((address) => !shown.has(address));
	return { to, cc, bcc };
}

function headerBlock(raw: ArrayBuffer): Array<[string, string]> {
	const text = new TextDecoder("latin1").decode(raw.slice(0, Math.min(raw.byteLength, 256 * 1024)));
	const end = text.search(/\r?\n\r?\n/);
	const lines = (end >= 0 ? text.slice(0, end) : text).replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
	return lines.flatMap((line) => {
		const colon = line.indexOf(":");
		return colon > 0 ? [[line.slice(0, colon).trim(), line.slice(colon + 1).trim()] as [string, string]] : [];
	});
}

/** A complete MIME message, as SendRawEmail and SESv2 `Content.Raw` carry it. */
export async function messageFromRaw(raw: ArrayBuffer, options: { from?: string; envelope: string[] }): Promise<SesMessage> {
	let parsed;
	try {
		parsed = await parseRawMime(raw);
	} catch (error) {
		if (error instanceof MimeLimitError) throw sesErrors.rejected(error.message);
		throw sesErrors.rejected("The raw message could not be parsed as MIME.");
	}
	const recipients = rawRecipients({
		to: splitEmailAddressList(parsed.toAddr),
		cc: splitEmailAddressList(parsed.ccAddr),
		bcc: splitEmailAddressList(parsed.bccAddr),
	}, options.envelope);
	const headers = withReplyTo(passedHeaders(headerBlock(raw)), splitEmailAddressList(parsed.replyTo));
	return {
		// Recipients see the From header; the identity the request names (Source, FromEmailAddress) must
		// be allowed too, so it is kept beside it.
		from: parsed.fromAddr || options.from || "",
		source: options.from,
		...recipients,
		subject: parsed.subject ?? "",
		text: parsed.text ?? (parsed.html ? undefined : ""),
		html: parsed.html ?? undefined,
		headers,
		attachments: parsed.attachments,
		inReplyTo: parsed.inReplyTo,
		references: parsed.references,
	};
}

type SimpleContent = {
	subject: string;
	text?: string;
	html?: string;
	headers: Record<string, string>;
	attachments: AttachmentContent[];
};

function simpleMessage(from: string, destination: { to: string[]; cc: string[]; bcc: string[] }, replyTo: string[], content: SimpleContent): SesMessage {
	return { from, ...destination, subject: content.subject, text: content.text, html: content.html, headers: withReplyTo(content.headers, replyTo), attachments: content.attachments };
}

type Json = Record<string, unknown>;
const object = (value: unknown): Json | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined);
const data = (value: unknown): string | undefined => {
	const text = object(value)?.Data;
	return typeof text === "string" ? text : undefined;
};

/** SESv2 `SendEmail` (`POST /v2/email/outbound-emails`). */
export async function parseV2Send(body: Uint8Array): Promise<SesOperation> {
	let input: Json | undefined;
	try {
		input = object(JSON.parse(new TextDecoder().decode(body)));
	} catch {
		input = undefined;
	}
	if (!input) throw sesErrors.badRequest("The request body must be a JSON object.");
	if (input.FromEmailAddressIdentityArn !== undefined) throw sesErrors.badRequest("FromEmailAddressIdentityArn is not supported; set FromEmailAddress.");
	const from = typeof input.FromEmailAddress === "string" ? input.FromEmailAddress : undefined;
	const destinationInput = object(input.Destination);
	const destination = {
		to: stringList(destinationInput?.ToAddresses, "Destination.ToAddresses"),
		cc: stringList(destinationInput?.CcAddresses, "Destination.CcAddresses"),
		bcc: stringList(destinationInput?.BccAddresses, "Destination.BccAddresses"),
	};
	const replyTo = stringList(input.ReplyToAddresses, "ReplyToAddresses");
	const content = object(input.Content);
	if (!content) throw sesErrors.badRequest("Content is required.");
	if (content.Template !== undefined) {
		throw sesErrors.badRequest("Template content is not supported here: there are no SES templates on this server. Send Simple or Raw content.");
	}
	const raw = object(content.Raw);
	if (raw) {
		const message = await messageFromRaw(base64Bytes(raw.Data, "Content.Raw.Data"), { from, envelope: [...destination.to, ...destination.cc, ...destination.bcc] });
		return { api: "v2", kind: "send", action: "SendEmail", message: { ...message, headers: withReplyTo(message.headers, replyTo) } };
	}
	const simple = object(content.Simple);
	if (!simple) throw sesErrors.badRequest("Content needs Simple, Raw or Template.");
	if (!from) throw sesErrors.badRequest("FromEmailAddress is required.");
	const body2 = object(simple.Body);
	const headerEntries = Array.isArray(simple.Headers)
		? (simple.Headers as unknown[]).flatMap((entry) => {
			const header = object(entry);
			return typeof header?.Name === "string" && typeof header.Value === "string" ? [[header.Name, header.Value] as [string, string]] : [];
		})
		: [];
	const attachments = Array.isArray(simple.Attachments)
		? (simple.Attachments as unknown[]).map((entry, index) => {
			const attachment = object(entry) ?? {};
			const inline = attachment.ContentDisposition === "INLINE";
			return {
				filename: typeof attachment.FileName === "string" && attachment.FileName ? attachment.FileName : `attachment-${index + 1}`,
				type: typeof attachment.ContentType === "string" && attachment.ContentType ? attachment.ContentType : "application/octet-stream",
				content: base64Bytes(attachment.RawContent, `Attachments[${index}].RawContent`),
				disposition: inline ? "inline" as const : "attachment" as const,
				contentId: typeof attachment.ContentId === "string" ? attachment.ContentId.replace(/^<|>$/g, "") : null,
			};
		})
		: [];
	return {
		api: "v2",
		kind: "send",
		action: "SendEmail",
		message: simpleMessage(from, destination, replyTo, {
			subject: data(simple.Subject) ?? "",
			text: data(body2?.Text),
			html: data(body2?.Html),
			headers: passedHeaders(headerEntries),
			attachments,
		}),
	};
}

/** `Prefix.member.1`, `Prefix.member.2`, … in index order. */
function members(params: URLSearchParams, prefix: string): string[] {
	const found: Array<[number, string]> = [];
	const pattern = new RegExp(`^${prefix.replace(/\./g, "\\.")}\\.member\\.(\\d+)$`);
	for (const [key, value] of params) {
		const match = pattern.exec(key);
		if (match) found.push([Number(match[1]), value]);
	}
	return found.sort((a, b) => a[0] - b[0]).map(([, value]) => value);
}

/** The Query API: `Action=SendEmail`, `SendRawEmail` or `GetSendQuota`, form-encoded. */
export async function parseV1(body: Uint8Array): Promise<SesOperation> {
	const params = new URLSearchParams(new TextDecoder().decode(body));
	const action = params.get("Action");
	if (action === "GetSendQuota") return { api: "v1", kind: "quota", action: "GetSendQuota" };
	if (action === "SendRawEmail") {
		const source = params.get("Source") ?? undefined;
		const message = await messageFromRaw(base64Bytes(params.get("RawMessage.Data"), "RawMessage.Data"), { from: source, envelope: members(params, "Destinations") });
		return { api: "v1", kind: "send", action: "SendRawEmail", message };
	}
	if (action === "SendEmail") {
		const source = params.get("Source");
		if (!source) throw sesErrors.badRequest("Source is required.");
		return {
			api: "v1",
			kind: "send",
			action: "SendEmail",
			message: simpleMessage(source, {
				to: members(params, "Destination.ToAddresses"),
				cc: members(params, "Destination.CcAddresses"),
				bcc: members(params, "Destination.BccAddresses"),
			}, members(params, "ReplyToAddresses"), {
				subject: params.get("Message.Subject.Data") ?? "",
				text: params.get("Message.Body.Text.Data") ?? undefined,
				html: params.get("Message.Body.Html.Data") ?? undefined,
				headers: {},
				attachments: [],
			}),
		};
	}
	if (action === "SendTemplatedEmail" || action === "SendBulkTemplatedEmail") {
		throw sesErrors.badRequest("Templated email is not supported here: there are no SES templates on this server. Use SendEmail or SendRawEmail.");
	}
	throw sesErrors.unknownOperation();
}

