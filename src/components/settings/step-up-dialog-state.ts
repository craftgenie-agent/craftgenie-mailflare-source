"use client";

/**
 * While an administrator step-up dialog is on screen, the post-sign-in passkey
 * prompt must stay out of the way. Each mounted dialog registers a stable id so
 * overlapping dialogs (and React's double effects in development) are counted
 * correctly.
 */
const visible = new Set<symbol>();

export function setStepUpDialogVisible(id: symbol, open: boolean): void {
	if (open) visible.add(id);
	else visible.delete(id);
}

export function isStepUpDialogVisible(): boolean {
	return visible.size > 0;
}
