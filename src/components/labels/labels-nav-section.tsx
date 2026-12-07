"use client";

import { useState } from "react";
import type { FormEvent } from "react";
import { usePathname } from "next/navigation";
import { Plus, Tag } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { NavItem } from "@/components/components-nav";
import { NavSectionHeader, useSectionOpen } from "@/components/nav-section-header";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { folderColorKeys } from "@/lib/folders/color-keys";
import { DEFAULT_FOLDER_COLOR, FOLDER_COLOR_OPTIONS } from "@/lib/folders/colors";
import { changeLabelOnMessagesRequest, createLabelRequest } from "@/lib/labels/client";
import { useMailboxLabels } from "./use-mailbox-labels";

/**
 * The sidebar's Labels section (CraftGenie fork, #6): the selected mailbox's labels with their
 * unread counts, each opening its label view. Dropping messages on a label applies it.
 */
export function LabelsNavSection() {
	const { t } = useLanguage();
	const pathname = usePathname();
	const { selectedMailbox } = useSelectedMailbox();
	const labels = useMailboxLabels(selectedMailbox?.id);
	const [open, toggle] = useSectionOpen("mailflare:nav:labels-section-open");
	const [dialogOpen, setDialogOpen] = useState(false);
	const [name, setName] = useState("");
	const [color, setColor] = useState<string>(DEFAULT_FOLDER_COLOR);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function create(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!selectedMailbox?.id || !name.trim()) return;
		setPending(true);
		setError(null);
		try {
			await createLabelRequest({ name: name.trim(), color, mailboxId: selectedMailbox.id });
			setName("");
			setColor(DEFAULT_FOLDER_COLOR);
			setDialogOpen(false);
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : t("labels.error"));
		} finally {
			setPending(false);
		}
	}

	return (
		<>
			<NavSectionHeader label={t("labels.title")} open={open} onToggle={toggle}>
				{selectedMailbox && (
					<Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
						<DialogTrigger asChild>
							<button
								type="button"
								className="flex h-7 w-7 items-center justify-center rounded-lg text-neutral-500 hover:bg-blue-50 hover:text-blue-700"
								aria-label={t("labels.create")}
							>
								<Plus className="h-4 w-4" />
							</button>
						</DialogTrigger>
						<DialogContent>
							<DialogHeader>
								<DialogTitle>{t("labels.create")}</DialogTitle>
								<DialogDescription>{t("labels.description")}</DialogDescription>
							</DialogHeader>
							<form onSubmit={create} className="space-y-4">
								<div className="space-y-2">
									<Label htmlFor="labelName">{t("labels.name")}</Label>
									<Input id="labelName" value={name} maxLength={64} onChange={(event) => setName(event.target.value)} placeholder={t("labels.createPlaceholder")} autoFocus />
								</div>
								<div className="space-y-2">
									<Label>{t("navigation.color")}</Label>
									<div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t("navigation.color")}>
										{FOLDER_COLOR_OPTIONS.map((option) => (
											<button
												key={option.value}
												type="button"
												role="radio"
												aria-checked={color === option.value}
												aria-label={t(folderColorKeys[option.value])}
												title={t(folderColorKeys[option.value])}
												onClick={() => setColor(option.value)}
												className={`h-8 w-8 rounded-full border-2 transition-transform hover:scale-110 ${color === option.value ? "border-neutral-900 ring-2 ring-neutral-300 ring-offset-2" : "border-transparent"}`}
												style={{ backgroundColor: option.value }}
											/>
										))}
									</div>
								</div>
								{error && <p role="alert" className="text-sm text-red-600">{error}</p>}
								<Button type="submit" disabled={pending || !name.trim()}>{t("labels.create")}</Button>
							</form>
						</DialogContent>
					</Dialog>
				)}
			</NavSectionHeader>
			{open && labels.length === 0 && <div className="px-4 py-1.5 text-xs text-neutral-500">{t("labels.none")}</div>}
			{open && labels.map((label) => (
				<NavItem
					key={label.id}
					wrap
					link={{
						href: `/label/${label.id}`,
						label: label.name,
						icon: Tag,
						iconColor: label.color,
						count: label.unread || undefined,
						onMessageDrop: (messageIds: string[]) => void changeLabelOnMessagesRequest(label.id, messageIds, "add").catch(() => undefined),
					}}
				/>
			))}
			{/* Keeps the active label visible when the section is collapsed. */}
			{!open && labels.filter((label) => pathname === `/label/${label.id}` || pathname.startsWith(`/label/${label.id}/`)).map((label) => (
				<NavItem key={label.id} wrap link={{ href: `/label/${label.id}`, label: label.name, icon: Tag, iconColor: label.color, count: label.unread || undefined }} />
			))}
		</>
	);
}
