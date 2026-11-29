"use client";

import { useEffect, useRef, useState } from "react";
import { KeyRound } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { addPasskey, loadSecurityStatus } from "@/components/settings/passkey-settings-utils";
import type { SecurityStatus } from "@/components/settings/passkey-settings-types";
import { StepUpDialog } from "@/components/settings/step-up-dialog";
import { isStepUpDialogVisible } from "@/components/settings/step-up-dialog-state";
import { refreshSecurityStatus } from "@/components/settings/security-status-store";
import { clearPasskeyNudgeMarker, dismissPasskeyNudge, readPasskeyNudgeMarker } from "./passkey-nudge-utils";

/**
 * CraftGenie fork: a gentle, once-per-sign-in offer to add a passkey.
 *
 * The login response leaves a short-lived marker cookie; this component reads
 * and removes it, re-checks that the account still has no passkey, and shows
 * the prompt. "Not now" is stored on the account for 30 days.
 */
export function PasskeyNudge() {
	const { t } = useLanguage();
	const [open, setOpen] = useState(false);
	const [status, setStatus] = useState<SecurityStatus | null>(null);
	const [stepUpOpen, setStepUpOpen] = useState(false);
	const started = useRef(false);

	useEffect(() => {
		if (started.current) return;
		if (!readPasskeyNudgeMarker()) return;
		// Never interrupt an administrator step-up with an optional prompt.
		if (isStepUpDialogVisible()) return;
		started.current = true;
		// Consume the marker before any await, so a reload cannot show it twice.
		clearPasskeyNudgeMarker();
		void (async () => {
			try {
				const current = await loadSecurityStatus();
				// A passkey added in another tab, or a passwordless account, must not see it.
				if (current.passkeys.length > 0 || !current.passwordSet) return;
				// A step-up dialog may have opened while the status was loading.
				if (isStepUpDialogVisible()) return;
				setStatus(current);
				setOpen(true);
			} catch {
				// The prompt is optional; a failed read stays quiet.
			}
		})();
	}, []);

	function notNow() {
		setOpen(false);
		void dismissPasskeyNudge();
	}

	async function add(token: string) {
		await addPasskey("", token);
		await refreshSecurityStatus(true);
		setOpen(false);
	}

	if (!open && !stepUpOpen) return null;

	return (
		<>
			<Dialog
				open={open}
				onOpenChange={(next) => {
					// Only "Not now" snoozes the prompt. Closing it another way
					// declines this sign-in without storing a 30-day choice.
					if (!next) setOpen(false);
				}}
			>
				<DialogContent className="sm:max-w-[440px]">
					<DialogHeader>
						<div className="mb-1 flex h-11 w-11 items-center justify-center rounded-full bg-blue-50 text-blue-600">
							<KeyRound className="h-5 w-5" />
						</div>
						<DialogTitle>{t("passkey.nudgeTitle")}</DialogTitle>
						<DialogDescription>{t("passkey.nudgeDescription")}</DialogDescription>
					</DialogHeader>
					<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
						<Button type="button" variant="outline" onClick={notNow}>
							{t("passkey.nudgeNotNow")}
						</Button>
						<Button
							type="button"
							onClick={() => {
								setOpen(false);
								setStepUpOpen(true);
							}}
						>
							<KeyRound className="h-4 w-4" />
							{t("passkey.nudgeAdd")}
						</Button>
					</div>
				</DialogContent>
			</Dialog>
			{status && (
				<StepUpDialog
					open={stepUpOpen}
					hasPassword={status.passwordSet}
					hasPasskey={status.passkeys.length > 0}
					requireSecondFactor={status.requireSecondFactor}
					totpEnabled={status.totpEnabled}
					action="passkey.add"
					onOpenChange={setStepUpOpen}
					onAuthorized={add}
				/>
			)}
		</>
	);
}
