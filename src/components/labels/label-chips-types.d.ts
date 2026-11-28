import type { LabelChip } from "@/lib/labels/types";

export type LabelChipsProps = {
	labels?: LabelChip[];
	className?: string;
	/** Shows a remove button on each chip. */
	onRemove?: (label: LabelChip) => void;
	removeLabel?: (label: LabelChip) => string;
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
