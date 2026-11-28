"use client";

import clsx from "clsx";
import { useLanguage } from "@/components/language-provider";
import type { StorageStatus } from "./storage-types";
import { formatStorageBytes } from "./storage-utils";

/** Mail, Drive, total and quota, with a bar when there is a quota. */
export function StorageUsage({ status }: { status: StorageStatus }) {
	const { t } = useLanguage();
	const percent = Math.min(100, status.percent ?? 0);
	const rows: Array<[string, string]> = [
		[t("storage.mail"), formatStorageBytes(status.mail)],
		[t("storage.drive"), formatStorageBytes(status.drive)],
		[t("storage.total"), formatStorageBytes(status.total)],
		[t("storage.quota"), status.quota === null ? t("storage.unlimited") : formatStorageBytes(status.quota)],
	];
	return (
		<div className="space-y-4">
			{status.quota !== null && (
				<div>
					<div role="progressbar" aria-label={t("storage.title")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="mb-1.5 h-2 overflow-hidden rounded-full bg-neutral-200">
						<div className={clsx("h-full rounded-full", status.level === 100 ? "bg-red-500" : status.level > 0 ? "bg-amber-500" : "bg-blue-600")} style={{ width: `${percent}%` }} />
					</div>
					<p className="text-sm text-neutral-600">{t("storage.ofQuota", { used: formatStorageBytes(status.total), quota: formatStorageBytes(status.quota), percent: String(status.percent ?? 0) })}</p>
				</div>
			)}
			<dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-4">
				{rows.map(([label, value]) => (
					<div key={label}>
						<dt className="text-neutral-500">{label}</dt>
						<dd className="font-medium text-neutral-900">{value}</dd>
					</div>
				))}
			</dl>
		</div>
	);
}
