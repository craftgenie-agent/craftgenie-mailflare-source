export function getSendErrorStatus(message: string): number {
	// CraftGenie fork: a suspended instance pauses sending; the API answers 403, not 500.
	if (message.startsWith("Sending is paused")) return 403;
	// CraftGenie fork (P1 item 6): the day's allowance is used up; 429 asks the client to wait.
	if (message.startsWith("The daily sending limit")) return 429;
	if (message === "Mailbox is required") return 400;
	if (message.startsWith("Attachments exceed") || message.startsWith("Subject exceeds") || message.startsWith("Headers exceed") || message.startsWith("Message exceeds Cloudflare") || message.startsWith("A message can include at most") || message.includes("exceeds the 25 MB attachment limit")) return 400;
	if (
		message === "Mailbox not found" ||
		message === "Sender account not found" ||
		message === "You do not have permission to send from this mailbox" ||
		message === "Sender address does not match the selected mailbox"
	) {
		return 403;
	}
	return 500;
}
