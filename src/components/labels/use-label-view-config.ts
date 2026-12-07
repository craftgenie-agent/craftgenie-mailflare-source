"use client";

import { useMemo } from "react";
import { Tag } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import type { MessageFolderConfig } from "@/components/messages/types";
import { useMailboxLabels } from "./use-mailbox-labels";

/**
 * The label view (`/label/<id>`, CraftGenie fork #6): every message of the selected mailbox
 * carrying the label, wherever it is filed, except Trash, Spam and drafts. It behaves like the
 * inbox list (same row actions), with the label as the only filter.
 */
export function useLabelViewConfig(labelId: string): MessageFolderConfig {
	const { t } = useLanguage();
	const { selectedMailbox } = useSelectedMailbox();
	const label = useMailboxLabels(selectedMailbox?.id).find((item) => item.id === labelId);
	const title = label?.name ?? t("labels.title");
	const emptyText = t("labels.empty");
	return useMemo(
		() => ({
			folder: "inbox",
			labelId,
			title,
			emptyText,
			hrefPrefix: `/label/${labelId}`,
			icon: Tag,
			showRowBadge: false,
		}),
		[labelId, title, emptyText],
	);
}
