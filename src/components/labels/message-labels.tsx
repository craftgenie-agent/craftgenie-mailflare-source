"use client";

import { useEffect, useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { changeLabelOnMessagesRequest, fetchMessageLabels, LABELS_CHANGED_EVENT } from "@/lib/labels/client";
import type { LabelChip } from "@/lib/labels/types";
import { LabelChips } from "./label-chips";
import { LabelMenu } from "./label-menu";

/** The open message's labels, reloaded whenever labels change. */
function useMessageLabels(messageId: string): LabelChip[] {
	const [state, setState] = useState<{ messageId: string; labels: LabelChip[] } | null>(null);
	useEffect(() => {
		let cancelled = false;
		const load = () => {
			fetchMessageLabels(messageId)
				.then((labels) => { if (!cancelled) setState({ messageId, labels }); })
				.catch(() => undefined);
		};
		load();
		window.addEventListener(LABELS_CHANGED_EVENT, load);
		return () => {
			cancelled = true;
			window.removeEventListener(LABELS_CHANGED_EVENT, load);
		};
	}, [messageId]);
	return state?.messageId === messageId ? state.labels : [];
}

/** Label chips under the open message's subject, each removable. */
export function MessageLabelsBar({ messageId, className }: { messageId: string; className?: string }) {
	const { t } = useLanguage();
	const labels = useMessageLabels(messageId);
	if (labels.length === 0) return null;
	return (
		<div className={className}>
			<LabelChips
				labels={labels}
				onRemove={(label) => void changeLabelOnMessagesRequest(label.id, [messageId], "remove").catch(() => undefined)}
				removeLabel={(label) => t("labels.remove", { name: label.name })}
			/>
		</div>
	);
}

/** The reading toolbar's label button for the open message. */
export function MessageLabelMenu({ messageId, mailboxId }: { messageId: string; mailboxId: string | null | undefined }) {
	const labels = useMessageLabels(messageId);
	const ids = new Set(labels.map((label) => label.id));
	return <LabelMenu variant="round" messageIds={[messageId]} mailboxId={mailboxId ?? undefined} applied={(id) => (ids.has(id) ? "all" : "none")} />;
}
