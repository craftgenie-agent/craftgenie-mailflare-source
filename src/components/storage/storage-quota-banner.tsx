"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import clsx from "clsx";
import { AlertTriangle } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import type { StorageStatus } from "./storage-types";
import { fetchStorageStatus, formatStorageBytes } from "./storage-utils";

/** Dashboard banner from 80% of the storage quota; at 100% it says new mail is being returned. */
export function StorageQuotaBanner() {
	const { t } = useLanguage();
	const [status, setStatus] = useState<StorageStatus | null>(null);

	useEffect(() => {
		let active = true;
		// The banner is advisory; a failed read just hides it.
		void fetchStorageStatus().then((next) => { if (active) setStatus(next); }).catch(() => undefined);
		return () => { active = false; };
	}, []);

	if (!status || status.quota === null || status.level === 0) return null;
	const values = { percent: String(status.percent ?? 100), used: formatStorageBytes(status.total), quota: formatStorageBytes(status.quota) };
	const full = status.level === 100;
	return (
		<div role="status" className={clsx("mx-2 mb-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border px-4 py-2.5 text-sm", full ? "border-red-200 bg-red-50 text-red-900" : "border-amber-200 bg-amber-50 text-amber-900")}>
			<AlertTriangle className="h-4 w-4 shrink-0" />
			<p className="min-w-0 flex-1">{t(full ? "storage.bannerFull" : "storage.bannerWarning", values)}</p>
			<Link href="/settings/storage" className="font-semibold underline underline-offset-2">{t("storage.manage")}</Link>
		</div>
	);
}
