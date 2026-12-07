import type { LabelChip } from "@/lib/labels/types";

/**
 * How many label chips a message row shows before folding the rest into a
 * "+N" chip. Gmail's list does the same; the tooltip and aria label on the
 * overflow chip name every folded label.
 */
export const MAX_VISIBLE_LABEL_CHIPS = 2;

export type LabelChipSummary = {
	/** Chips to show, in display order, after removing the one for the open label view. */
	visible: LabelChip[];
	/** Names of the labels folded into the "+N" chip, in display order. */
	overflowNames: string[];
};

/**
 * The chips a list row or the reading pane shows for one message.
 *
 * `hiddenLabelId` drops the label whose view is open (`/label/<id>`): Gmail does
 * not repeat the label you are looking at on every row. `maxVisible` caps the
 * chips actually drawn; the rest are returned by name so the caller can render
 * one "+N" chip that lists them.
 */
export function summarizeLabelChips(
	labels: LabelChip[] | undefined,
	options: { hiddenLabelId?: string | null; maxVisible?: number } = {},
): LabelChipSummary {
	const { hiddenLabelId, maxVisible = Number.POSITIVE_INFINITY } = options;
	const remaining = (labels ?? []).filter((label) => !hiddenLabelId || label.id !== hiddenLabelId);
	const limit = Math.max(0, maxVisible);
	return {
		visible: remaining.slice(0, limit),
		overflowNames: remaining.slice(limit).map((label) => label.name),
	};
}
