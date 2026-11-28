import type { ProviderVerdicts } from "@/lib/spam/types";

export type IntakeInput = {
	/** Envelope sender. */
	from: string;
	/** Envelope recipient (one message per recipient). */
	to: string;
	raw: ArrayBuffer;
	/** Lower-cased header names to values, as the Worker handler receives them. */
	headers: Record<string, string>;
	/** Authentication and spam verdicts the receiving provider computed (SES), for spam analysis. */
	verdicts?: ProviderVerdicts;
	/** The IP that connected to the provider's MX, when the headers do not carry it. */
	senderIp?: string;
};

export type IntakeActions = {
	/** Refuse the message at the edge; the SMTP listener answers 550, the relay tells the Worker to setReject. */
	reject?: (reason: string) => Promise<void> | void;
	/** Relay the raw message to another address; returns whether it went out. */
	forward?: (destination: string, headers: Record<string, string>) => Promise<boolean>;
};

export type IntakeResult =
	| { action: "reject"; reason: string }
	| { action: "forward"; forwardedTo: string | null }
	| { action: "store"; rawR2Key: string; forwardedTo: string | null };

/**
 * How intake treats a recipient whose owner is over the storage quota (src/lib/quota): `enforce`
 * refuses it; `skip` stores it without checking, for the SMTP listener (it already decided at RCPT)
 * and for Resend/SES, which cannot refuse after accepting. The warning sweep then tells the user
 * and the admin that the account is full.
 */
export type IntakeQuotaMode = "enforce" | "skip";
