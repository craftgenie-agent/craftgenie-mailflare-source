"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StorageUsage } from "@/components/storage/storage-usage";
import type { AccountStorage } from "@/components/storage/storage-types";
import { bytesToGigabytes, fetchAccountStorage, formatStorageBytes, gigabytesToBytes, saveAccountStorageQuota } from "@/components/storage/storage-utils";

type Mode = "default" | "unlimited" | "custom";

function modeOf(storage: AccountStorage): Mode {
	return storage.override === "default" ? "default" : storage.override === null ? "unlimited" : "custom";
}

export default function AccountStoragePage() {
	const { t } = useLanguage();
	const { id } = useParams<{ id: string }>();
	const [storage, setStorage] = useState<AccountStorage | null>(null);
	const [mode, setMode] = useState<Mode>("default");
	const [gigabytes, setGigabytes] = useState(20);
	const [saving, setSaving] = useState(false);
	const [message, setMessage] = useState("");

	function apply(next: AccountStorage) {
		setStorage(next);
		setMode(modeOf(next));
		if (typeof next.override === "number") setGigabytes(bytesToGigabytes(next.override) ?? 0);
	}

	useEffect(() => {
		void fetchAccountStorage(id).then(apply).catch((error) => setMessage(error instanceof Error ? error.message : t("storage.loadFailed")));
	}, [id, t]);

	async function save(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setSaving(true);
		setMessage("");
		try {
			apply(await saveAccountStorageQuota(id, mode === "default" ? "default" : mode === "unlimited" ? null : gigabytesToBytes(gigabytes)));
			setMessage(t("storage.accountSaved"));
		} catch (error) {
			setMessage(error instanceof Error ? error.message : t("storage.saveFailed"));
		} finally {
			setSaving(false);
		}
	}

	if (!storage) return <p className="text-sm text-neutral-500">{message || t("storage.loading")}</p>;
	const defaultLabel = storage.defaultQuota === null ? t("storage.unlimited") : formatStorageBytes(storage.defaultQuota);
	const options: Array<[Mode, string]> = [
		["default", t("storage.modeDefault", { quota: defaultLabel })],
		["unlimited", t("storage.unlimited")],
		["custom", t("storage.modeCustom")],
	];

	return (
		<div className="space-y-6">
			<div>
				<h1 className="text-2xl md:text-3xl font-medium text-neutral-900">{t("storage.title")}</h1>
				<p className="mt-2 text-sm text-neutral-500">{t("storage.accountDescription")}</p>
			</div>
			<section className="rounded-3xl bg-white p-6"><StorageUsage status={storage} /></section>
			<form onSubmit={(event) => void save(event)} className="space-y-4 rounded-3xl bg-white p-6">
				<fieldset className="space-y-2" disabled={!storage.editable || saving}>
					<legend className="mb-2 text-base font-semibold text-neutral-900">{t("storage.quota")}</legend>
					{options.map(([value, label]) => (
						<label key={value} className="flex items-center gap-2 text-sm text-neutral-800">
							<input type="radio" name="storage-mode" value={value} checked={mode === value} onChange={() => setMode(value)} />
							{label}
						</label>
					))}
					{mode === "custom" && (
						<div className="space-y-2 pt-2">
							<Label htmlFor="storage-quota-gb">{t("storage.quotaGb")}</Label>
							<Input id="storage-quota-gb" type="number" min="0" max="1000000" step="any" value={gigabytes} onChange={(event) => setGigabytes(Number(event.target.value))} className="max-w-40" required />
						</div>
					)}
				</fieldset>
				{!storage.editable && <p className="text-sm text-neutral-500">{t("storage.primaryOnly")}</p>}
				{message && <p role="status" className="text-sm text-neutral-700">{message}</p>}
				{storage.editable && <Button type="submit" disabled={saving || (mode === "custom" && !(gigabytes >= 0))}>{saving ? t("common.saving") : t("general.save")}</Button>}
			</form>
		</div>
	);
}
