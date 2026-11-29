"use client";

import { authFetch } from "@/lib/auth/client";
import { PASSKEY_NUDGE_COOKIE, hasPasskeyNudgeCookie } from "@/lib/auth/webauthn/nudge-utils";

/** Whether this sign-in carried the one-shot passkey prompt marker. */
export function readPasskeyNudgeMarker(): boolean {
	if (typeof document === "undefined") return false;
	return hasPasskeyNudgeCookie(document.cookie);
}

/** Removes the one-shot marker, so a reload cannot show the prompt again. */
export function clearPasskeyNudgeMarker(): void {
	if (typeof document === "undefined") return;
	document.cookie = `${PASSKEY_NUDGE_COOKIE}=; Path=/; Max-Age=0`;
}

/** Stores "Not now" for this account; the server hides the prompt for 30 days. */
export async function dismissPasskeyNudge(): Promise<void> {
	await authFetch("/api/settings/passkeys/nudge", {
		method: "POST",
		redirectOnUnauthorized: false,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ action: "dismiss" }),
	}).catch(() => undefined);
}
