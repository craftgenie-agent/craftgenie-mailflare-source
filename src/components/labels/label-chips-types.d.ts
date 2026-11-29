import type { LabelChip } from "@/lib/labels/types";

export type LabelChipsProps = {
	labels?: LabelChip[];
	className?: string;
	/** Shows a remove button on each chip. */
	onRemove?: (label: LabelChip) => void;
	removeLabel?: (label: LabelChip) => string;
	/** Drop the chip for the label whose view is open, as Gmail does. */
	hiddenLabelId?: string | null;
	/** Draw at most this many chips, folding the rest into a "+N" chip. */
	maxVisible?: number;
	/**
	 * `inline` (the default) sits the chips in a line of text, as the one-row list
	 * and the reading pane use. `block` gives them their own line, under the
	 * preview in a narrow row.
	 */
	layout?: "inline" | "block";
};

export type LabelMenuProps = {
	messageIds: string[];
	mailboxId: string | undefined;
	/** Labels the messages already carry: every message ("all") or some of them. */
	applied?: (labelId: string) => "all" | "some" | "none";
	disabled?: boolean;
	/** Button style: the reading toolbar's round icon button, or the list toolbar's. */
	variant?: "round" | "toolbar";
};
