/**
 * CraftGenie fork (P1 item 6): what counts as a bounce for the automatic pause.
 *
 * Only a failure while the provider was being asked to accept the message counts. A
 * refusal by this server, a suspended instance, a database or webhook failure after the
 * provider already accepted the mail, and a transient provider failure (throttling, an
 * outage, a network error) do not: those are not deliverability signals and would let an
 * incident pause healthy sending.
 */
export function shouldRecordBounce(input: {
	/** The provider call was reached. */
	providerAttempted: boolean;
	/** The provider returned successfully. */
	providerAccepted: boolean;
	/** This server refused the send, or the instance is suspended. */
	refused: boolean;
	/** The provider failed for a reason a retry could fix. */
	transient: boolean;
}): boolean {
	return input.providerAttempted && !input.providerAccepted && !input.refused && !input.transient;
}
