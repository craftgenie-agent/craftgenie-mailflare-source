"use client";

import { useEffect, useState } from "react";
import { fetchMailboxLabels, LABELS_CHANGED_EVENT } from "@/lib/labels/client";
import type { MailboxLabelSummary } from "@/lib/labels/types";

/** The labels a mailbox's messages can carry, with counts; reloads when labels change. */
export function useMailboxLabels(mailboxId: string | undefined): MailboxLabelSummary[] {
	const [state, setState] = useState<{ mailboxId: string; labels: MailboxLabelSummary[] } | null>(null);

	useEffect(() => {
		if (!mailboxId) return;
		let cancelled = false;
		const load = () => {
			fetchMailboxLabels(mailboxId)
				.then((labels) => { if (!cancelled) setState({ mailboxId, labels }); })
				.catch(() => undefined);
		};
		load();
		window.addEventListener(LABELS_CHANGED_EVENT, load);
		// Reading a message changes the unread counts.
		window.addEventListener("mailflare:messages-changed", load);
		return () => {
			cancelled = true;
			window.removeEventListener(LABELS_CHANGED_EVENT, load);
			window.removeEventListener("mailflare:messages-changed", load);
		};
	}, [mailboxId]);

	return mailboxId && state?.mailboxId === mailboxId ? state.labels : [];
}
