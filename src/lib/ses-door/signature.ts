import { Sha256 } from "@aws-crypto/sha256-js";
import { SignatureV4 } from "@smithy/signature-v4";
import { timingSafeEqualText } from "@/lib/api-keys";
import { sesErrors } from "./errors";
import type { SesSignatureCheck } from "./types";

/** The request as it arrived, before any parsing: what the client signed. */
export type SesRawRequest = {
	method: string;
	url: URL;
	/** Lower-case names; repeated headers joined with ", " as Node and fetch do. */
	headers: Record<string, string>;
	body: Uint8Array;
};

/** AWS refuses a signature more than 15 minutes away from its own clock, in either direction. */
export const MAX_CLOCK_SKEW_MS = 15 * 60 * 1000;
const SERVICE = "ses";
/** Any AWS-style region name (`eu-central-1`, `us-gov-west-1`, `ap-southeast-5`), so apps keep the one they have. */
const REGION = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
const AUTHORIZATION = /^AWS4-HMAC-SHA256\s+Credential=([^,\s]+),\s*SignedHeaders=([^,\s]+),\s*Signature=([0-9a-f]{64})\s*$/;
const AMZ_DATE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;

export function parseAmzDate(value: string): Date | null {
	const match = AMZ_DATE.exec(value);
	if (!match) return null;
	const [, y, mo, d, h, mi, s] = match.map(Number);
	const date = new Date(Date.UTC(y!, mo! - 1, d!, h!, mi!, s!));
	return Number.isNaN(date.getTime()) ? null : date;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function queryOf(url: URL): Record<string, string | string[]> {
	const query: Record<string, string | string[]> = {};
	for (const [key, value] of url.searchParams) {
		const existing = query[key];
		query[key] = existing === undefined ? value : Array.isArray(existing) ? [...existing, value] : [existing, value];
	}
	return query;
}

/**
 * Checks an AWS Signature Version 4 `Authorization` header. The canonical request is rebuilt and signed
 * again by Amazon's own signer (`@smithy/signature-v4`, the one the AWS SDK for JavaScript uses), with
 * the stored secret and exactly the headers the client listed, then compared in constant time. Throws a
 * `SesError` saying why it failed; nothing here reads the database except through `secretFor`.
 */
export async function verifySignature(
	request: SesRawRequest,
	secretFor: (accessKeyId: string) => Promise<string | null>,
	now: Date,
): Promise<SesSignatureCheck> {
	if (request.url.searchParams.has("X-Amz-Signature")) throw sesErrors.accessDenied("Pre-signed URLs are not supported. Sign the Authorization header.");
	const authorization = request.headers.authorization;
	if (!authorization) throw sesErrors.missingAuth();
	const match = AUTHORIZATION.exec(authorization.trim());
	if (!match) throw sesErrors.incompleteSignature("Authorization header requires AWS4-HMAC-SHA256 with Credential, SignedHeaders and Signature.");
	const [, credential, signedHeaderList, signature] = match as unknown as [string, string, string, string];
	const parts = credential.split("/");
	if (parts.length !== 5 || parts[4] !== "aws4_request") throw sesErrors.incompleteSignature("Credential must be <key>/<date>/<region>/ses/aws4_request.");
	const [accessKeyId, scopeDate, region, service] = parts as [string, string, string, string];
	if (service !== SERVICE) throw sesErrors.badSignature();
	if (!REGION.test(region)) throw sesErrors.incompleteSignature(`Unknown region ${region}.`);

	const signedHeaders = signedHeaderList.split(";");
	if (signedHeaders.some((name) => !name || name !== name.toLowerCase()) || [...signedHeaders].sort().join(";") !== signedHeaderList) {
		throw sesErrors.incompleteSignature("SignedHeaders must be lower case and sorted.");
	}
	if (!signedHeaders.includes("host")) throw sesErrors.incompleteSignature("The host header must be signed.");
	// The signer re-derives x-amz-date from the signing date; a client that signed only `date` cannot be checked.
	if (!signedHeaders.includes("x-amz-date")) throw sesErrors.incompleteSignature("The x-amz-date header must be signed.");
	const amzDate = request.headers["x-amz-date"] ?? "";
	const signingDate = parseAmzDate(amzDate);
	if (!signingDate) throw sesErrors.incompleteSignature("x-amz-date must be an ISO 8601 basic timestamp such as 20261127T101500Z.");
	if (amzDate.slice(0, 8) !== scopeDate) throw sesErrors.badSignature();
	if (Math.abs(now.getTime() - signingDate.getTime()) > MAX_CLOCK_SKEW_MS) throw sesErrors.expired(amzDate);
	for (const name of signedHeaders) {
		if (name !== "content-length" && request.headers[name] === undefined) throw sesErrors.badSignature();
	}

	// The payload hash is computed here, never taken from the client: a signed x-amz-content-sha256 must
	// equal it, and UNSIGNED-PAYLOAD (or streaming) is refused, so the body is always covered.
	const payloadHash = await sha256Hex(request.body);
	const claimedHash = request.headers["x-amz-content-sha256"];
	if (claimedHash !== undefined && !timingSafeEqualText(claimedHash.toLowerCase(), payloadHash)) throw sesErrors.badSignature();

	const secret = await secretFor(accessKeyId);
	if (secret === null) throw sesErrors.unknownKey();

	const headers: Record<string, string> = {};
	for (const name of signedHeaders) headers[name] = request.headers[name] ?? "";
	// A proxy may forward the body chunked and drop Content-Length; its value is the body's length either way,
	// and the body itself is covered by the payload hash.
	if (signedHeaders.includes("content-length")) headers["content-length"] = String(request.body.byteLength);
	const signable = new Set(signedHeaders);
	const unsignable = new Set<string>();
	if (!signable.has("x-amz-content-sha256")) {
		// Hand the signer the hash without signing it, so it does not hash the body a second time in JavaScript.
		headers["x-amz-content-sha256"] = payloadHash;
		unsignable.add("x-amz-content-sha256");
	}
	const host = request.headers.host ?? "";
	const signer = new SignatureV4({
		credentials: { accessKeyId, secretAccessKey: secret },
		region,
		service: SERVICE,
		sha256: Sha256,
		uriEscapePath: true,
		applyChecksum: false,
	});
	const signed = await signer.sign(
		{
			method: request.method.toUpperCase(),
			protocol: request.url.protocol,
			hostname: host.replace(/:\d+$/, ""),
			path: request.url.pathname,
			query: queryOf(request.url),
			headers,
		},
		{ signingDate, signableHeaders: signable, unsignableHeaders: unsignable },
	);
	const expected = AUTHORIZATION.exec(String(signed.headers.authorization ?? ""));
	if (!expected || expected[2] !== signedHeaderList || !timingSafeEqualText(expected[3]!, signature)) throw sesErrors.badSignature();
	return { accessKeyId, region, signature };
}
