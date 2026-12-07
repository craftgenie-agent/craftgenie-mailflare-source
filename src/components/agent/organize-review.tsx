"use client";

import { useEffect, useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { authFetch } from "@/lib/auth/client";
import { announceOrganizeChange } from "@/lib/organize/client-events";
import type { OrganizeReviewData } from "./organize-review-types";
import { approvalNotice, reviewTitleKey } from "./organize-review-utils";

/**
 * Approve or reject a label, folder or rule change an assistant or MCP key proposed (CraftGenie
 * fork, #7). Shows the change in plain language and, for rules, how much existing mail it matches.
 */
export function OrganizeReview({ requestId }: { requestId: string }) {
	const { t } = useLanguage();
	const [request, setRequest] = useState<OrganizeReviewData | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [outcome, setOutcome] = useState<"approved" | "rejected" | null>(null);
	const [notice, setNotice] = useState<ReturnType<typeof approvalNotice>>(null);

	useEffect(() => {
		void authFetch(`/api/agent/organize-requests/${encodeURIComponent(requestId)}`).then(async (response) => {
			const data = await response.json() as OrganizeReviewData & { error?: string };
			if (!response.ok) throw new Error(data.error || t("agent.organizeReview.loadFailed"));
			setRequest(data);
		}).catch((cause) => setError(cause instanceof Error ? cause.message : t("agent.organizeReview.loadFailed")));
	}, [requestId, t]);

	async function decide(decision: "confirm" | "reject") {
		setBusy(true);
		setError(null);
		try {
			const response = await authFetch(`/api/agent/organize-requests/${encodeURIComponent(requestId)}/${decision}`, { method: "POST" });
			const data = await response.json() as { error?: string; applyError?: string; sendError?: string; partial?: string };
			if (!response.ok) throw new Error(data.error || t("agent.organizeReview.failed"));
			// Approved, but part of it did not happen: a rule not run, invitations or contacts not saved (#28).
			setNotice(approvalNotice(data));
			setOutcome(decision === "confirm" ? "approved" : "rejected");
			announceOrganizeChange();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : t("agent.organizeReview.failed"));
		} finally {
			setBusy(false);
		}
	}

	return <div className="max-w-2xl p-8">
		<h1 className="text-2xl font-semibold">{t(reviewTitleKey(request?.kind))}</h1>
		{error && <p role="alert" className="mt-4 text-red-600">{error}</p>}
		{!error && !request && <p className="mt-4">{t("agent.organizeReview.loading")}</p>}
		{outcome && <p className="mt-4" role="status">{outcome === "approved" ? t("agent.organizeReview.approved") : t("agent.organizeReview.rejected")}</p>}
		{notice && <p role="alert" className="mt-2 text-red-600">{t(notice.key, { error: notice.error })}</p>}
		{request && !outcome && <>
			<p className="mt-2 text-sm text-neutral-500">{request.mailboxAddress ? t("agent.organizeReview.requestedBy", { actor: request.actor, mailbox: request.mailboxAddress }) : t("agent.organizeReview.requestedByAccount", { actor: request.actor })}</p>
			<p className="mt-4 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">{t("agent.organizeReview.aiProposed")}</p>
			<p className="mt-4 whitespace-pre-wrap break-words" data-testid="organize-summary">{request.summary}</p>
			{request.matchCount !== null && request.kind.startsWith("rule.") && <p className="mt-4 text-sm">{t("agent.organizeReview.matches", { count: request.matchCount })}{request.applyToExisting || request.kind === "rule.apply" ? ` ${t("agent.organizeReview.applyNote")}` : ""}</p>}
			{request.sample.length > 0 && <>
				<h2 className="mt-4 text-sm font-medium">{t("agent.organizeReview.sampleTitle")}</h2>
				<ul className="mt-1 space-y-1 text-sm">
					{request.sample.map((item) => <li key={item.id} className="break-words"><span className="font-medium">{item.subject || "—"}</span> <span className="text-neutral-500">· {item.from} · {new Date(item.receivedAt).toLocaleDateString()}</span></li>)}
				</ul>
			</>}
			{request.status === "pending"
				? <div className="mt-6 flex gap-2">
					<Button onClick={() => decide("confirm")} disabled={busy}>{busy ? t("agent.organizeReview.approving") : t("agent.organizeReview.approve")}</Button>
					<Button variant="outline" onClick={() => decide("reject")} disabled={busy}>{t("agent.organizeReview.reject")}</Button>
				</div>
				: <p className="mt-6">{t("agent.organizeReview.status", { status: request.status })}{request.error ? ` ${request.error}` : ""}</p>}
		</>}
	</div>;
}
