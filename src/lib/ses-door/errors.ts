import type { SesApi } from "./types";

/**
 * An error the SES door answers with: the code and HTTP status Amazon SES uses for the same case, so
 * SDKs raise the exception class apps already handle. Codes differ between the two APIs; `v1` names the
 * Query API code when it is not the same as the SESv2 one.
 */
export class SesError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status = 400,
		readonly v1?: { code: string; status?: number },
	) {
		super(message);
	}

	codeFor(api: SesApi): string {
		return api === "v1" && this.v1 ? this.v1.code : this.code;
	}

	statusFor(api: SesApi): number {
		return api === "v1" && this.v1?.status ? this.v1.status : this.status;
	}
}

export const sesErrors = {
	missingAuth: () => new SesError("MissingAuthenticationTokenException", "Missing Authentication Token", 403, { code: "MissingAuthenticationToken" }),
	incompleteSignature: (detail: string) => new SesError("IncompleteSignatureException", detail, 400, { code: "IncompleteSignature" }),
	unknownKey: () => new SesError("UnrecognizedClientException", "The security token included in the request is invalid.", 403, { code: "InvalidClientTokenId" }),
	badSignature: () => new SesError("SignatureDoesNotMatch", "The request signature we calculated does not match the signature you provided. Check your AWS Secret Access Key and signing method.", 403),
	expired: (date: string) => new SesError("InvalidSignatureException", `Signature expired: ${date} is outside the allowed 15 minute window.`, 403, { code: "RequestExpired", status: 400 }),
	replayed: () => new SesError("InvalidSignatureException", "This signed request was already used. Sign a new request.", 403, { code: "SignatureDoesNotMatch" }),
	accessDenied: (detail: string) => new SesError("AccessDeniedException", detail, 403, { code: "AccessDenied" }),
	notAllowedFrom: (address: string) => new SesError("MailFromDomainNotVerifiedException", `This key may not send from ${address || "this address"}.`, 400),
	rejected: (detail: string) => new SesError("MessageRejected", detail, 400),
	badRequest: (detail: string) => new SesError("BadRequestException", detail, 400, { code: "InvalidParameterValue" }),
	rate: () => new SesError("TooManyRequestsException", "Maximum sending rate exceeded.", 429, { code: "Throttling", status: 400 }),
	daily: () => new SesError("LimitExceededException", "Daily message quota exceeded.", 400, { code: "Throttling" }),
	tooLarge: () => new SesError("MessageRejected", "Message is too large.", 400),
	unknownOperation: () => new SesError("UnknownOperationException", "This operation is not supported here.", 404, { code: "InvalidAction", status: 400 }),
	internal: () => new SesError("InternalFailure", "The request could not be completed. Try again.", 500, { code: "InternalFailure" }),
};

const XMLNS = "http://ses.amazonaws.com/doc/2010-12-01/";

export function escapeXml(value: string): string {
	return value.replace(/[<>&'"]/g, (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[char]!);
}

/** A successful Query API answer: `<{Action}Response><{Action}Result>…`. `result` is already-escaped XML. */
export function v1Response(action: string, result: string, requestId: string): Response {
	const body = `<?xml version="1.0" encoding="UTF-8"?>\n<${action}Response xmlns="${XMLNS}"><${action}Result>${result}</${action}Result><ResponseMetadata><RequestId>${requestId}</RequestId></ResponseMetadata></${action}Response>`;
	return new Response(body, { status: 200, headers: { "Content-Type": "text/xml", "x-amzn-RequestId": requestId } });
}

export function v2Response(body: unknown, requestId: string): Response {
	return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json", "x-amzn-RequestId": requestId } });
}

/**
 * The error document each API uses: Query answers `<ErrorResponse>` XML; SESv2 (REST/JSON) answers the
 * code in `x-amzn-ErrorType` and the message in a JSON body.
 */
export function errorResponse(api: SesApi, error: SesError, requestId: string): Response {
	const code = error.codeFor(api);
	const status = error.statusFor(api);
	if (api === "v1") {
		const type = status >= 500 ? "Receiver" : "Sender";
		const body = `<?xml version="1.0" encoding="UTF-8"?>\n<ErrorResponse xmlns="${XMLNS}"><Error><Type>${type}</Type><Code>${escapeXml(code)}</Code><Message>${escapeXml(error.message)}</Message></Error><RequestId>${requestId}</RequestId></ErrorResponse>`;
		return new Response(body, { status, headers: { "Content-Type": "text/xml", "x-amzn-RequestId": requestId } });
	}
	return new Response(JSON.stringify({ __type: code, message: error.message }), {
		status,
		headers: { "Content-Type": "application/json", "x-amzn-ErrorType": code, "x-amzn-RequestId": requestId },
	});
}
