"use client";

import { useState } from "react";
import type { FormEvent } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, Minus, Plus, Tag } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { changeLabelOnMessagesRequest, createLabelRequest } from "@/lib/labels/client";
import { DEFAULT_FOLDER_COLOR } from "@/lib/folders/colors";
import { cn } from "@/lib/utils";
import type { LabelMenuProps } from "./label-chips-types";
import { useMailboxLabels } from "./use-mailbox-labels";

const itemClass = "flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-sm text-neutral-700 outline-none data-[disabled]:opacity-50 data-[highlighted]:bg-neutral-100";

/**
 * Adds and removes labels on one or more messages (CraftGenie fork, #6): a checklist of the
 * mailbox's labels, and a field that creates a label and applies it at once.
 */
export function LabelMenu({ messageIds, mailboxId, applied, disabled, variant = "toolbar" }: LabelMenuProps) {
	const { t } = useLanguage();
	const labels = useMailboxLabels(mailboxId);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [newName, setNewName] = useState("");

	async function run(task: () => Promise<unknown>) {
		setPending(true);
		setError(null);
		try {
			await task();
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : t("labels.error"));
		} finally {
			setPending(false);
		}
	}

	function toggle(labelId: string) {
		const state = applied?.(labelId) ?? "none";
		void run(() => changeLabelOnMessagesRequest(labelId, messageIds, state === "all" ? "remove" : "add"));
	}

	function create(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const name = newName.trim();
		if (!name || !mailboxId) return;
		void run(async () => {
			const label = await createLabelRequest({ name, color: DEFAULT_FOLDER_COLOR, mailboxId });
			if (messageIds.length) await changeLabelOnMessagesRequest(label.id, messageIds, "add");
			setNewName("");
		});
	}

	const trigger = variant === "round"
		? (
			<Button type="button" variant="ghost" size="roundedSM" className="h-8 w-8 shrink-0 p-0" aria-label={t("labels.menu")} disabled={disabled || !mailboxId}>
				<Tag size={16} />
			</Button>
		)
		: (
			<Button variant="ghost" size="sm" aria-label={t("labels.menu")} disabled={disabled || !mailboxId}>
				<Tag className="h-4 w-4" />
			</Button>
		);

	return (
		<DropdownMenu.Root onOpenChange={(open) => { if (!open) setError(null); }}>
			<Tooltip label={t("labels.menu")}>
				<DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
			</Tooltip>
			<DropdownMenu.Portal>
				<DropdownMenu.Content align="end" sideOffset={4} className="z-[130] max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height))] w-60 overflow-y-auto rounded-xl border border-neutral-200 bg-white p-2 shadow-lg">
					<DropdownMenu.Label className="px-3 pb-1 pt-1 text-sm font-medium text-neutral-500">{t("labels.applyTo")}</DropdownMenu.Label>
					{labels.length === 0 && <p className="px-3 py-2 text-sm text-neutral-500">{t("labels.none")}</p>}
					{labels.map((label) => {
						const state = applied?.(label.id) ?? "none";
						return (
							<DropdownMenu.CheckboxItem
								key={label.id}
								className={itemClass}
								checked={state === "all" ? true : state === "some" ? "indeterminate" : false}
								disabled={pending || messageIds.length === 0}
								onSelect={(event) => {
									event.preventDefault();
									toggle(label.id);
								}}
							>
								<span className="flex h-4 w-4 items-center justify-center rounded border border-neutral-300">
									{state === "all" && <Check className="h-3 w-3" />}
									{state === "some" && <Minus className="h-3 w-3" />}
								</span>
								<span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: label.color }} />
								<span className="truncate">{label.name}</span>
							</DropdownMenu.CheckboxItem>
						);
					})}
					<DropdownMenu.Separator className="my-1 h-px bg-neutral-100" />
					<form onSubmit={create} className="flex items-center gap-1 px-1 pt-1">
						<input
							value={newName}
							onChange={(event) => setNewName(event.target.value)}
							// Keep the menu's type-ahead from swallowing the keys typed here.
							onKeyDown={(event) => event.stopPropagation()}
							placeholder={t("labels.createPlaceholder")}
							aria-label={t("labels.create")}
							maxLength={64}
							className="h-8 min-w-0 flex-1 rounded-md border border-neutral-200 px-2 text-sm outline-none focus:border-blue-500"
						/>
						<Button type="submit" variant="ghost" size="sm" disabled={pending || !newName.trim()} aria-label={t("labels.create")}>
							<Plus className="h-4 w-4" />
						</Button>
					</form>
					{error && <p role="alert" className={cn("px-3 pt-2 text-xs text-red-600")}>{error}</p>}
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	);
}
