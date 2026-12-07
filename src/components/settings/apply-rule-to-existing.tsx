"use client";

import { useEffect, useState } from "react";
import { RefreshCw } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { alertDialog, confirmDialog } from "@/components/ui/confirm-dialog";
import { authFetch } from "@/lib/auth/client";
import { dispatchLabelsChanged } from "@/lib/labels/client";
import type { RuleJobSummary } from "@/lib/rules/types";

async function readJson<T>(response: Response): Promise<T> {
	const data = (await response.json().catch(() => ({}))) as T & { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Request failed");
	return data;
}

/**
 * "Apply to existing mail" for a mailbox rule (CraftGenie fork, #6): counts the matching
 * messages, asks, then starts the background run and shows its progress until it ends.
 */
export function ApplyRuleToExisting({ ruleId }: { ruleId: string }) {
	const { t } = useLanguage();
	const [job, setJob] = useState<RuleJobSummary | null>(null);
	const [busy, setBusy] = useState(false);
	const running = job?.status === "queued" || job?.status === "running";

	useEffect(() => {
		if (!running) return;
		const timer = window.setInterval(() => {
			void authFetch(`/api/routing-rules/${encodeURIComponent(ruleId)}/apply`)
				.then((response) => readJson<{ job: RuleJobSummary | null }>(response))
				.then((data) => {
					setJob(data.job);
					if (data.job && data.job.status !== "queued" && data.job.status !== "running") dispatchLabelsChanged();
				})
				.catch(() => undefined);
		}, 1500);
		return () => window.clearInterval(timer);
	}, [running, ruleId]);

	async function start() {
		setBusy(true);
		try {
			const preview = await readJson<{ count: number }>(await authFetch(`/api/routing-rules/${encodeURIComponent(ruleId)}/apply`));
			if (preview.count === 0) {
				await alertDialog(t("rules.applyExisting.noMatches"));
				return;
			}
			const confirmed = await confirmDialog({
				title: t("rules.applyExisting.title"),
				message: t("rules.applyExisting.confirm", { count: preview.count }),
				confirmLabel: t("rules.applyExisting.action"),
			});
			if (!confirmed) return;
			const started = await readJson<{ job: RuleJobSummary }>(await authFetch(`/api/routing-rules/${encodeURIComponent(ruleId)}/apply`, { method: "POST" }));
			setJob(started.job);
		} catch (error) {
			await alertDialog(error instanceof Error ? error.message : t("labels.error"));
		} finally {
			setBusy(false);
		}
	}

	return (
		<span className="flex items-center gap-2" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
			{job && (
				<span className="text-xs text-neutral-500" aria-live="polite">
					{running
						? t("rules.applyExisting.progress", { processed: job.processed, total: job.total })
						: job.status === "completed"
							? t("rules.applyExisting.done", { count: job.changed })
							: t("rules.applyExisting.failed")}
				</span>
			)}
			<Tooltip label={t("rules.applyExisting.action")}>
				<Button type="button" variant="ghost" size="sm" disabled={busy || running} onClick={() => void start()} aria-label={t("rules.applyExisting.action")}>
					<RefreshCw className="h-4 w-4" />
				</Button>
			</Tooltip>
		</span>
	);
}
