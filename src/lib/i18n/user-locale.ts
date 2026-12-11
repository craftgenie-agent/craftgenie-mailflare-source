"use client";

import { clearCurrentUserCache } from "@/hooks/use-current-user";
import { authFetch } from "@/lib/auth/client";
import type { Locale } from "./types";

/**
 * Saves the language chosen in Settings on the account (CraftGenie fork), so other browsers and devices
 * switch to it at sign-in. The cached session is dropped so the next page check sees the new choice.
 */
export async function saveUserLocale(locale: Locale): Promise<void> {
	const response = await authFetch("/api/settings/language", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ locale }),
	}).catch(() => null);
	if (response?.ok) clearCurrentUserCache();
}
