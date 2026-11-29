"use client";

import { useEffect, useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { StorageUsage } from "@/components/storage/storage-usage";
import type { StorageStatus } from "@/components/storage/storage-types";
import { fetchStorageStatus } from "@/components/storage/storage-utils";

export default function SettingsStoragePage() {
	const { t } = useLanguage();
	const [status, setStatus] = useState<StorageStatus | null>(null);
	const [error, setError] = useState("");

	useEffect(() => {
		let active = true;
		void fetchStorageStatus()
			.then((next) => { if (active) setStatus(next); })
			.catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : t("storage.loadFailed")); });
		return () => { active = false; };
	}, [t]);

	return (
		<div className="space-y-4 py-4">
			<div>
				<h1 className="text-xl font-semibold text-neutral-900">{t("storage.title")}</h1>
				<p className="mt-1 text-sm text-neutral-500">{t("storage.description")}</p>
			</div>
			<section className="rounded-3xl bg-white p-6">
				{status ? <StorageUsage status={status} /> : <p className="text-sm text-neutral-500">{error || t("storage.loading")}</p>}
			</section>
		</div>
	);
}
