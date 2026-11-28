"use client";

import { X } from "@/components/icons";
import { cn } from "@/lib/utils";
import type { LabelChipsProps } from "./label-chips-types";

/** Small coloured label names, as Gmail shows them before a subject. */
export function LabelChips({ labels, className, onRemove, removeLabel }: LabelChipsProps) {
	if (!labels?.length) return null;
	return (
		<span className={cn("inline-flex min-w-0 flex-wrap items-center gap-1 align-middle", className)}>
			{labels.map((label) => (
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
		</span>
	);
}
