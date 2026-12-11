import { DRIVE_REFRESH_EVENT } from "@/app/(drive)/drive-events";

/**
 * Browser side of the app tools (CraftGenie fork, #28): after the assistant saved files to Drive,
 * the open Drive listing (and its storage bar) reloads, as after an upload.
 */
export function appResultChangedDrive(toolName: string | null | undefined, result: unknown): boolean {
	if (toolName !== "save_attachments_to_drive" || !result || typeof result !== "object" || Array.isArray(result)) return false;
	const saved = (result as { saved?: unknown }).saved;
	return Array.isArray(saved) && saved.length > 0;
}

export function announceDriveChange(): void {
	window.dispatchEvent(new Event(DRIVE_REFRESH_EVENT));
}
