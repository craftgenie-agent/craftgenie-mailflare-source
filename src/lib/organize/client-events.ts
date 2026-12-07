import { dispatchLabelsChanged } from "@/lib/labels/client";

/**
 * Browser side of the organize tools (CraftGenie fork, #7): after a change that happened at once
 * (not a proposal, list or preview), the views showing labels, folders and messages reload.
 */

const IMMEDIATE_TOOLS = new Set(["manage_labels", "manage_folders", "label_emails", "move_emails_to_folder"]);
const CHANGE_KEYS = ["label", "folder", "deleted", "changed", "moved"];

export function organizeResultChangedMailbox(toolName: string | null | undefined, result: unknown): boolean {
	if (!toolName || !IMMEDIATE_TOOLS.has(toolName) || !result || typeof result !== "object" || Array.isArray(result)) return false;
	const value = result as Record<string, unknown>;
	if (value.status === "pending_approval" || "error" in value) return false;
	return CHANGE_KEYS.some((key) => key in value);
}

export function announceOrganizeChange(): void {
	// Also announces a messages change, so lists and counts reload.
	dispatchLabelsChanged();
	window.dispatchEvent(new Event("mailflare:folders-changed"));
}
