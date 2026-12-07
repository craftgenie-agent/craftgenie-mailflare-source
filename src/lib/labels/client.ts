"use client";

import { authFetch } from "@/lib/auth/client";
import { dispatchMessagesChanged } from "@/lib/messages/change-events";
import type { LabelChip, LabelSummary, MailboxLabelSummary } from "./types";

/** Fired after labels or a message's labels change, so lists, chips and the sidebar reload. */
export const LABELS_CHANGED_EVENT = "mailflare:labels-changed";

export function dispatchLabelsChanged(): void {
	window.dispatchEvent(new Event(LABELS_CHANGED_EVENT));
	// List rows carry their labels, so they reload too.
	dispatchMessagesChanged();
}

async function json<T>(response: Response): Promise<T> {
	const data = (await response.json().catch(() => ({}))) as T & { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Request failed");
	return data;
}

export async function fetchMailboxLabels(mailboxId: string): Promise<MailboxLabelSummary[]> {
	const data = await json<{ labels?: MailboxLabelSummary[] }>(await authFetch(`/api/labels?${new URLSearchParams({ mailboxId })}`, { cache: "no-store" }));
	return data.labels ?? [];
}

export async function fetchMessageLabels(messageId: string): Promise<LabelChip[]> {
	const data = await json<{ labels?: LabelChip[] }>(await authFetch(`/api/messages/${encodeURIComponent(messageId)}/labels`, { cache: "no-store" }));
	return data.labels ?? [];
}

export async function createLabelRequest(input: { name: string; color?: string; mailboxId?: string }): Promise<LabelSummary> {
	const data = await json<{ label: LabelSummary }>(await authFetch("/api/labels", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(input),
	}));
	dispatchLabelsChanged();
	return data.label;
}

export async function updateLabelRequest(labelId: string, input: { name?: string; color?: string }): Promise<LabelSummary> {
	const data = await json<{ label: LabelSummary }>(await authFetch(`/api/labels/${encodeURIComponent(labelId)}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(input),
	}));
	dispatchLabelsChanged();
	return data.label;
}

export async function deleteLabelRequest(labelId: string): Promise<void> {
	await json(await authFetch(`/api/labels/${encodeURIComponent(labelId)}`, { method: "DELETE" }));
	dispatchLabelsChanged();
}

/** The most message ids `POST /api/labels/:id/messages` accepts in one request. */
const MESSAGES_PER_REQUEST = 500;

export async function changeLabelOnMessagesRequest(labelId: string, messageIds: string[], action: "add" | "remove"): Promise<number> {
	// Selected conversations expand to all their messages, which can exceed one request's limit.
	let changed = 0;
	try {
		for (let offset = 0; offset < messageIds.length; offset += MESSAGES_PER_REQUEST) {
			const data = await json<{ changed: number }>(await authFetch(`/api/labels/${encodeURIComponent(labelId)}/messages`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ messageIds: messageIds.slice(offset, offset + MESSAGES_PER_REQUEST), action }),
			}));
			changed += data.changed;
		}
	} finally {
		// Earlier chunks may have changed messages even if a later one failed.
		dispatchLabelsChanged();
	}
	return changed;
}
