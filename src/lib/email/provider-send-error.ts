/**
 * CraftGenie fork (P1 item 6): a provider send error that says whether it was transient.
 *
 * Automatic sending protection counts a provider refusing a recipient, not an outage,
 * throttling or a network failure: those say nothing about the addresses being mailed and
 * would pause a healthy instance after a brief provider incident.
 */
export class ProviderSendError extends Error {
	constructor(
		message: string,
		readonly provider: "cloudflare" | "resend" | "ses",
		/** The provider's HTTP status, or null for a network/transport failure. */
		readonly status: number | null,
		readonly transient: boolean,
		readonly code?: string,
	) {
		super(message);
		this.name = "ProviderSendError";
	}
}

/** A provider HTTP status that asks us to retry rather than refusing the message. */
export function isTransientStatus(status: number | null): boolean {
	return status === null || status === 408 || status === 425 || status === 429 || status >= 500;
}

/** Throttling and service errors that AWS reports with a 4xx status. */
export function isTransientAwsCode(code: string): boolean {
	return /throttl|toomany|requesttimeout|serviceunavailable|internalfailure|slowdown/i.test(code);
}

/** True when a send failed for a reason a retry could fix, so it is not a bounce. */
export function isTransientProviderError(error: unknown): boolean {
	return error instanceof ProviderSendError && error.transient;
}
