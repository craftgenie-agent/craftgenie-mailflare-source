import { sendEmail } from "@/lib/email/send";
import { isInstanceSuspended, SUSPENSION_NOTICE_EN } from "@/lib/billing/suspension";
import { normalizeEmailAddress } from "@/lib/email/address";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { getSendErrorStatus } from "@/app/api/send/error-utils";
import { SesError, errorResponse, escapeXml, sesErrors, v1Response, v2Response } from "./errors";
import { findSesKeyForSigning, mailboxSendingAddresses, touchSesKey } from "./keys";
import { claimSend, completeSend, releaseSend, sentLast24Hours } from "./limits";
import { parseV1, parseV2Send, routeOperation } from "./request-utils";
import { sesDoorSettings } from "./settings";
import { verifySignature, type SesRawRequest } from "./signature";
import type { SesApi, SesDoorOptions, SesKeyRecord, SesMessage, SesOperation } from "./types";

/** SES accepts up to 40 MB per message after base64; a little room for the JSON or form around it. */
export const MAX_SES_BODY_BYTES = 41 * 1024 * 1024;
const LAST_USED_WRITE_INTERVAL_MS = 60_000;

/** Errors of the normal send path, in SES terms. Unknown ones become InternalFailure and are logged. */
export function sesErrorForSend(error: unknown, from: string): SesError {
	if (error instanceof SesError) return error;
	const message = error instanceof Error ? error.message : "Send failed";
	if (message === "Sender address does not match the selected mailbox") return sesErrors.notAllowedFrom(from);
	const status = getSendErrorStatus(message);
	if (status === 403) return sesErrors.accessDenied(message);
	// CraftGenie fork (P1 item 6): the daily sending limit is an SES daily quota refusal, not
	// an internal failure; a 4xx makes the caller release the reservation it claimed.
	if (status === 429) return sesErrors.daily();
	if (status === 400 || message.startsWith("Sending is not set up") || message === "At least one recipient is required" || message.startsWith("A message can have at most")) {
		return sesErrors.rejected(message);
	}
	console.error("SES door send failed", error);
	return sesErrors.internal();
}

async function assertAllowedFrom(env: CloudflareEnv, key: SesKeyRecord, message: SesMessage): Promise<void> {
	const allowed = new Set(key.allowedFrom.length ? key.allowedFrom : await mailboxSendingAddresses(env, key.mailboxId));
	for (const identity of [message.from, message.source]) {
		if (identity === undefined) continue;
		const address = normalizeEmailAddress(identity);
		if (!address || !allowed.has(address)) throw sesErrors.notAllowedFrom(address || identity);
	}
}

function quotaResponse(api: SesApi, limits: { max24HourSend: number; maxSendRate: number }, sent: number, requestId: string): Response {
	if (api === "v1") {
		const number = (value: number) => value.toFixed(1);
		return v1Response("GetSendQuota", `<Max24HourSend>${number(limits.max24HourSend)}</Max24HourSend><MaxSendRate>${number(limits.maxSendRate)}</MaxSendRate><SentLast24Hours>${number(sent)}</SentLast24Hours>`, requestId);
	}
	return v2Response({
		DedicatedIpAutoWarmupEnabled: false,
		EnforcementStatus: "HEALTHY",
		ProductionAccessEnabled: true,
		SendingEnabled: true,
		SendQuota: { Max24HourSend: limits.max24HourSend, MaxSendRate: limits.maxSendRate, SentLast24Hours: sent },
		SuppressionAttributes: { SuppressedReasons: [] },
	}, requestId);
}

function sentResponse(operation: Extract<SesOperation, { kind: "send" }>, messageId: string, requestId: string): Response {
	return operation.api === "v1"
		? v1Response(operation.action, `<MessageId>${escapeXml(messageId)}</MessageId>`, requestId)
		: v2Response({ MessageId: messageId }, requestId);
}

/**
 * The SES door: answers Amazon SES SendEmail / SendRawEmail (Query API) and SESv2 SendEmail, plus the
 * quota reads, for apps that only change their endpoint and key pair. Mail goes through `sendEmail`, the
 * same path as the composer and `/api/v1/send`: sender checks, the Sent copy, the provider with its DKIM,
 * webhooks and the audit log. Framework-free, so the Node server and the Worker mount it before the app.
 */
export async function handleSesRequest(env: CloudflareEnv, request: SesRawRequest, basePath: string, options: SesDoorOptions = {}): Promise<Response> {
	const requestId = crypto.randomUUID();
	const now = options.now?.() ?? new Date();
	const path = request.url.pathname.slice(basePath.length) || "/";
	const route = routeOperation(request.method.toUpperCase(), path, request.headers["content-type"] ?? "");
	const api: SesApi = route?.api ?? "v1";
	try {
		// CraftGenie fork: a suspended instance refuses every key, before the signature is looked up.
		if (isInstanceSuspended()) throw sesErrors.accessDenied(SUSPENSION_NOTICE_EN);
		if (!route || route.name === "unknown") throw sesErrors.unknownOperation();
		let found: Awaited<ReturnType<typeof findSesKeyForSigning>> = null;
		const signature = await verifySignature(request, async (accessKeyId) => {
			found = await findSesKeyForSigning(env, accessKeyId);
			return found?.secret ?? null;
		}, now);
		const signer = found as Awaited<ReturnType<typeof findSesKeyForSigning>>;
		if (!signer) throw sesErrors.unknownKey();
		const { key } = signer;
		if (!key.lastUsedAt || now.getTime() - key.lastUsedAt.getTime() > LAST_USED_WRITE_INTERVAL_MS) await touchSesKey(env, key.id, now);

		const operation = route.name === "SendEmail" ? await parseV2Send(request.body) : route.name === "GetAccount" ? { api: "v2" as const, kind: "quota" as const, action: "GetAccount" as const } : await parseV1(request.body);
		const { limits } = sesDoorSettings();
		if (operation.kind === "quota") return quotaResponse(operation.api, limits, await sentLast24Hours(env, key.userId, now), requestId);

		const { message } = operation;
		await assertAllowedFrom(env, key, message);
		if (!message.to.length) throw sesErrors.rejected("At least one To address is required.");
		const claim = await claimSend(env, { keyId: key.id, userId: key.userId, signature: signature.signature, now, limits });
		if (claim.kind === "replay") {
			if (claim.messageId) return sentResponse(operation, claim.messageId, requestId);
			throw sesErrors.replayed();
		}
		let result: Awaited<ReturnType<typeof sendEmail>>;
		try {
			result = await sendEmail(env, {
				userId: key.userId,
				mailboxId: key.mailboxId,
				from: message.from,
				to: message.to,
				cc: message.cc,
				bcc: message.bcc,
				subject: message.subject,
				text: message.text,
				html: message.html,
				headers: message.headers,
				attachments: message.attachments,
				inReplyTo: message.inReplyTo ?? null,
				references: message.references?.length ? message.references : null,
				publicOrigin: env.APP_URL || `https://${request.headers.host ?? request.url.host}`,
			});
		} catch (error) {
			// A refusal (4xx) is raised before the provider has the message, so the slot and the signature
			// are free again. Anything else may have happened after the provider took it (deliverEmail
			// still writes rows and the audit entry then), so the reservation stays: a replay is refused
			// rather than risk a second copy.
			const refusal = sesErrorForSend(error, message.from);
			if (refusal.status < 500) await releaseSend(env, claim.id).catch(() => undefined);
			throw refusal;
		}
		// From here the message is out: the reservation stays whatever fails, so a replay never sends it
		// twice (it is then refused instead of answered with the id), and the client is told it was sent.
		await completeSend(env, claim.id, result.messageId).catch((error) => console.error("SES door could not record a sent message", error));
		await createAuditLog(env, {
			actorUserId: key.userId,
			mailboxId: key.mailboxId,
			messageId: result.messageId,
			action: "email.send.ses",
			metadata: { key: key.name, accessKeyId: key.accessKeyId, api: operation.api, action: operation.action },
		}).catch((error) => console.error("SES door audit entry skipped", error));
		return sentResponse(operation, result.messageId, requestId);
	} catch (error) {
		const sesError = error instanceof SesError ? error : (console.error("SES door request failed", error), sesErrors.internal());
		return errorResponse(api, sesError, requestId);
	}
}

/** For an adapter that refused the body before reading it all. */
export function tooLargeResponse(method: string, path: string, contentType: string): Response {
	const api = routeOperation(method.toUpperCase(), path, contentType)?.api ?? "v1";
	return errorResponse(api, sesErrors.tooLarge(), crypto.randomUUID());
}
