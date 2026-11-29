import type { LabelChip } from "@/lib/labels/types";

type SelectedRow = {
	labels?: LabelChip[];
	/** Conversation rows: how many of the row's messages carry each label (from /api/messages). */
	labelCounts?: Record<string, number>;
	threadMessageIds?: string[];
};

/**
 * Whether the selected rows' messages carry a label: every one, some, or none. A conversation row
 * shows the union of its messages' labels, so it is counted per message, or applying a label to a
 * partly labelled conversation would remove it instead.
 */
export function labelSelectionState(rows: SelectedRow[], labelId: string): "all" | "some" | "none" {
	let total = 0;
	let carrying = 0;
	for (const row of rows) {
		const size = row.threadMessageIds?.length ?? 1;
		total += size;
		carrying += Math.min(size, row.labelCounts?.[labelId] ?? (row.labels?.some((label) => label.id === labelId) ? size : 0));
	}
	if (carrying === 0) return "none";
	return carrying >= total ? "all" : "some";
}
