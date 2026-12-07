"use client";

import { X } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { cn } from "@/lib/utils";
import { summarizeLabelChips } from "./label-chips-utils";
import type { LabelChipsProps } from "./label-chips-types";

/**
 * Small coloured label names. The one-row list shows them before the subject, as
 * Gmail does; a narrow (three-line) row passes `layout="block"` so they sit under
 * the preview and cannot cut the subject off. The open label view's own chip is
 * hidden, and beyond `maxVisible` the rest fold into one "+N" chip whose tooltip
 * and aria label name the labels it stands for.
 */
export function LabelChips({ labels, className, onRemove, removeLabel, hiddenLabelId, maxVisible, layout = "inline" }: LabelChipsProps) {
	const { t } = useLanguage();
	const { visible, overflowNames } = summarizeLabelChips(labels, { hiddenLabelId, maxVisible });
	if (visible.length === 0 && overflowNames.length === 0) return null;
	const moreLabel = overflowNames.length > 0 ? t("labels.more", { names: overflowNames.join(", ") }) : null;
	return (
		<span
			className={cn(
				"min-w-0 flex-wrap items-center gap-1",
				layout === "block" ? "flex" : "inline-flex align-middle",
				className,
			)}
		>
			{visible.map((label) => (
				<span
					key={label.id}
					data-label-chip={label.name}
					className="inline-flex max-w-40 items-center gap-1 rounded px-1.5 py-px text-[11px] font-medium leading-4 text-white"
					style={{ backgroundColor: label.color }}
				>
					<span className="truncate">{label.name}</span>
					{onRemove && (
						<button
							type="button"
							className="-mr-0.5 rounded-sm opacity-80 hover:opacity-100 focus-visible:outline focus-visible:outline-1 focus-visible:outline-white"
							aria-label={removeLabel?.(label) ?? label.name}
							onClick={(event) => {
								event.preventDefault();
								event.stopPropagation();
								onRemove(label);
							}}
						>
							<X className="h-3 w-3" />
						</button>
					)}
				</span>
			))}
			{moreLabel && (
				<span
					data-label-chip-overflow={overflowNames.length}
					role="img"
					aria-label={moreLabel}
					title={moreLabel}
					className="inline-flex items-center rounded bg-neutral-100 px-1.5 py-px text-[11px] font-medium leading-4 text-neutral-600 ring-1 ring-inset ring-neutral-300"
				>
					+{overflowNames.length}
				</span>
			)}
		</span>
	);
}
