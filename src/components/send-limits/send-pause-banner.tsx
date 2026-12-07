"use client";

import { useEffect, useState } from "react";
import { useLanguage } from "@/components/language-provider";

type Status = { paused: boolean; canResume: boolean; reason: string | null };

/**
 * CraftGenie fork (P1 item 6): the notice every signed-in page shows while automatic
 * sending protection has paused the instance. It asks one small endpoint after mount, so
 * pages that are not signed in never pay for the check, and a primary admin gets the
 * resume control here.
 */
export function SendPauseBanner() {
	const { t } = useLanguage();
	const [status, setStatus] = useState<Status | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState(false);

	useEffect(() => {
		let cancelled = false;
		let lastLoad = 0;
		let lastPath = window.location.pathname;
		const load = async () => {
			lastLoad = Date.now();
			try {
				const response = await fetch("/api/send-limits/status", { cache: "no-store" });
				const body = response.ok ? (await response.json()) as Status : null;
				if (!cancelled) setStatus(body);
			} catch {
				// Keep the last known state; the next tick tries again.
			}
		};
		void load();
		// The root layout keeps this component's state across a login redirect, so a
		// mount-only fetch would stay 401. Watch the path (cheap, no request) and refetch
		// when it changes, on focus, and at most once a minute while visible so a pause
		// that happens during a session is noticed without a reload.
		const timer = setInterval(() => {
			const path = window.location.pathname;
			if (path !== lastPath) {
				lastPath = path;
				void load();
			} else if (document.visibilityState === "visible" && Date.now() - lastLoad > 60_000) {
				void load();
			}
		}, 5_000);
		const onWake = () => { if (document.visibilityState === "visible") void load(); };
		window.addEventListener("focus", onWake);
		document.addEventListener("visibilitychange", onWake);
		return () => {
			cancelled = true;
			clearInterval(timer);
			window.removeEventListener("focus", onWake);
			document.removeEventListener("visibilitychange", onWake);
		};
	}, []);

	if (!status?.paused) return null;

	const resume = async () => {
		setBusy(true);
		setError(false);
		try {
			const response = await fetch("/api/admin/send-limits", { method: "POST" });
			if (!response.ok) throw new Error("resume failed");
			setStatus({ ...status, paused: false });
		} catch {
			setError(true);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div role="alert" className="sticky top-0 z-[190] border-b border-red-300 bg-red-50 px-4 py-2 text-center text-sm text-red-900">
			<span>{error ? t("sendLimits.resumeFailed") : status.reason === "manual" ? t("sendLimits.pausedManual") : t("sendLimits.paused")}</span>
			{status.canResume ? (
				<>
					{" "}
					<button type="button" onClick={resume} disabled={busy} className="font-medium underline underline-offset-2 disabled:opacity-60">
						{busy ? t("sendLimits.resuming") : t("sendLimits.resume")}
					</button>
				</>
			) : null}
		</div>
	);
}
