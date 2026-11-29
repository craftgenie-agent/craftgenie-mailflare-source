import { authFetch } from "@/lib/auth/client";
import type { SesKeyListItem } from "./ses-keys-settings-types";

async function readJson<T>(response: Response): Promise<T & { error?: unknown }> {
	return response.json().catch(() => ({})) as Promise<T & { error?: unknown }>;
}

const errorText = (error: unknown, fallback: string) => (typeof error === "string" ? error : fallback);

export async function loadSesKeys(): Promise<SesKeyListItem[]> {
	const response = await authFetch("/api/ses-keys");
	const data = await readJson<{ sesKeys?: SesKeyListItem[] }>(response);
	if (!response.ok || !data.sesKeys) throw new Error(errorText(data.error, "Could not load SES keys"));
	return data.sesKeys;
}

/** Comma, space or newline separated addresses; empty allows every address of the mailbox. */
export function parseAllowedFrom(value: string): string[] {
	return value.split(/[\s,;]+/).map((item) => item.trim()).filter(Boolean);
}

export async function createSesKey(input: { name: string; mailboxId: string; allowedFrom: string[] }): Promise<{ sesKey: SesKeyListItem; secretAccessKey: string }> {
	const response = await authFetch("/api/ses-keys", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
	const data = await readJson<{ sesKey?: SesKeyListItem; secretAccessKey?: string }>(response);
	if (!response.ok || !data.sesKey || !data.secretAccessKey) throw new Error(errorText(data.error, "Could not create SES key"));
	return { sesKey: data.sesKey, secretAccessKey: data.secretAccessKey };
}

export async function revokeSesKey(id: string): Promise<void> {
	const response = await authFetch(`/api/ses-keys?id=${encodeURIComponent(id)}`, { method: "DELETE" });
	if (!response.ok) throw new Error(errorText((await readJson<object>(response)).error, "Could not revoke SES key"));
}

/** The endpoint an app points its SES client at: this site's origin plus the door's prefix. */
export function sesEndpointFor(origin: string): string {
	return `${origin.replace(/\/+$/, "")}/ses`;
}
