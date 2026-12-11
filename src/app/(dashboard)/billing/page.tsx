import { redirect } from "next/navigation";
import { getEnv } from "@/lib/cloudflare";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getBillingUsage } from "@/lib/billing/usage";
import { isInstanceSuspended } from "@/lib/billing/suspension";
import { getServerTranslator } from "@/lib/i18n/server";
import { formatStorageBytes } from "@/lib/quota/quota-utils";

export const dynamic = "force-dynamic";

/**
 * CraftGenie fork: the billing notice page the primary admin may reach while the instance
 * is suspended. It is read-only and uses the same numbers as `GET /api/v1/billing/usage`.
 */
export default async function BillingPage() {
	const env = getEnv();
	const user = await getCurrentUser(env);
	if (!user) redirect("/login");
	if (user.role !== "admin" || !user.isPrimaryAdmin) redirect("/inbox");
	const [usage, t] = await Promise.all([getBillingUsage(env), getServerTranslator()]);
	const suspended = isInstanceSuspended();
	return (
		<div className="mx-auto max-w-3xl space-y-6 p-6">
			<h1 className="text-2xl font-medium text-neutral-900 md:text-3xl">{t("billing.title")}</h1>
			{suspended && (
				<p role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
					{t("suspension.notice")}
				</p>
			)}
			<p className="text-sm text-neutral-600">
				{usage.seats.limit === null
					? t("billing.unlimitedSeats", { used: usage.seats.used })
					: t("billing.seatsUsed", { used: usage.seats.used, limit: usage.seats.limit })}
			</p>
			<section className="space-y-2">
				<h2 className="text-sm font-medium text-neutral-900">{t("billing.storageTitle")}</h2>
				<ul className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 bg-white">
					{usage.accounts.map((account) => (
						<li key={account.id} className="flex items-center justify-between gap-4 px-4 py-3 text-sm">
							<span className="min-w-0 truncate">{account.email}</span>
							<span className="shrink-0 tabular-nums text-neutral-600">{formatStorageBytes(account.totalBytes)}</span>
						</li>
					))}
				</ul>
			</section>
		</div>
	);
}
