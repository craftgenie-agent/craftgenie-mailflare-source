"use client";

import { useEffect, useState } from "react";
import { Copy, KeyRound, Plus, Trash2 } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { Button } from "@/components/ui/button";
import { confirmDestructive } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { List, ListRow } from "@/components/ui/list";
import { formatUserDate } from "@/lib/time/utils";
import type { SesKeyListItem } from "./ses-keys-settings-types";
import { createSesKey, loadSesKeys, parseAllowedFrom, revokeSesKey, sesEndpointFor } from "./ses-keys-settings-utils";

/**
 * CraftGenie fork: key pairs for apps that send through the Amazon SES API (docs/api.md). One mailbox per
 * key; the secret is shown once.
 */
export function SesKeysSettings() {
	const { t } = useLanguage();
	const { mailboxes, selectedMailbox } = useSelectedMailbox();
	const [keys, setKeys] = useState<SesKeyListItem[]>([]);
	const [loading, setLoading] = useState(true);
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [name, setName] = useState("");
	const [mailboxId, setMailboxId] = useState("");
	const [allowedFrom, setAllowedFrom] = useState("");
	const [created, setCreated] = useState<{ accessKeyId: string; secretAccessKey: string } | null>(null);
	const [copied, setCopied] = useState<string | null>(null);
	const [revokingId, setRevokingId] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		void loadSesKeys()
			.then((items) => { if (!cancelled) setKeys(items); })
			.catch((cause) => { if (!cancelled) setError(cause instanceof Error ? cause.message : t("sesKeys.loadFailed")); })
			.finally(() => { if (!cancelled) setLoading(false); });
		return () => { cancelled = true; };
	}, [t]);

	// Shown only inside the dialog, which renders on the client.
	const endpoint = typeof window === "undefined" ? "/ses" : sesEndpointFor(window.location.origin);

	const mailboxLabel = (id: string) => {
		const mailbox = mailboxes.find((item) => item.id === id);
		return mailbox ? `${mailbox.localPart}@${mailbox.hostname}` : id;
	};

	async function create(event: React.FormEvent) {
		event.preventDefault();
		setBusy(true);
		setError(null);
		try {
			const result = await createSesKey({ name: name.trim(), mailboxId, allowedFrom: parseAllowedFrom(allowedFrom) });
			setCreated({ accessKeyId: result.sesKey.accessKeyId, secretAccessKey: result.secretAccessKey });
			setKeys((current) => [...current, result.sesKey]);
			setName("");
			setAllowedFrom("");
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : t("sesKeys.createFailed"));
		} finally { setBusy(false); }
	}

	async function revoke(key: SesKeyListItem) {
		if (!await confirmDestructive(t("sesKeys.revokeConfirm", { name: key.name }))) return;
		setRevokingId(key.id);
		setError(null);
		try {
			await revokeSesKey(key.id);
			setKeys((current) => current.filter((item) => item.id !== key.id));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : t("sesKeys.revokeFailed"));
		} finally { setRevokingId(null); }
	}

	const copy = (label: string, value: string) => void navigator.clipboard.writeText(value).then(() => setCopied(label));

	return <section className="space-y-4">
		<div className="flex items-center justify-between gap-4">
			<h2 className="text-xl font-medium">{t("sesKeys.title")}</h2>
			<Dialog open={open} onOpenChange={(next) => { if (busy) return; setOpen(next); setError(null); if (next && !mailboxId) setMailboxId(selectedMailbox?.id ?? mailboxes[0]?.id ?? ""); if (!next) { setCreated(null); setCopied(null); } }}>
				<DialogTrigger asChild><Button type="button" variant="outline"><Plus className="h-4 w-4" />{t("sesKeys.new")}</Button></DialogTrigger>
				<DialogContent className="max-h-[calc(100vh-4rem)] overflow-y-auto">
					<DialogHeader><DialogTitle>{created ? t("sesKeys.createdTitle") : t("sesKeys.createTitle")}</DialogTitle><DialogDescription>{created ? t("sesKeys.copyNow") : t("sesKeys.endpoint", { url: endpoint })}</DialogDescription></DialogHeader>
					{!created && <form onSubmit={(event) => void create(event)} className="space-y-4">
						<div className="space-y-2"><Label htmlFor="ses-key-name">{t("sesKeys.name")}</Label><Input id="ses-key-name" value={name} onChange={(event) => setName(event.target.value)} maxLength={100} /></div>
						<div className="space-y-2"><Label htmlFor="ses-key-mailbox">{t("sesKeys.mailbox")}</Label>
							<select id="ses-key-mailbox" className="w-full rounded-md border border-neutral-200 bg-white px-3 py-2 text-sm" value={mailboxId} onChange={(event) => setMailboxId(event.target.value)}>
								{mailboxes.map((mailbox) => <option key={mailbox.id} value={mailbox.id}>{mailbox.localPart}@{mailbox.hostname}</option>)}
							</select>
						</div>
						<div className="space-y-2"><Label htmlFor="ses-key-from">{t("sesKeys.allowedFrom")}</Label><Input id="ses-key-from" value={allowedFrom} onChange={(event) => setAllowedFrom(event.target.value)} /><p className="text-xs text-neutral-500">{t("sesKeys.allowedFromHint")}</p></div>
						<Button type="submit" disabled={busy || !name.trim() || !mailboxId}><KeyRound className="h-4 w-4" />{busy ? t("sesKeys.creating") : t("sesKeys.create")}</Button>
					</form>}
					{created && <div className="space-y-3 rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm">
						{([["endpoint", t("sesKeys.endpointLabel"), endpoint], ["id", t("sesKeys.accessKeyId"), created.accessKeyId], ["secret", t("sesKeys.secretAccessKey"), created.secretAccessKey]] as const).map(([id, label, value]) => <div key={id} className="space-y-1">
							<span className="block font-medium">{label}</span>
							<div className="flex items-center gap-2"><code className="block flex-1 break-all rounded bg-white p-2 text-xs">{value}</code><Button type="button" size="sm" variant="outline" onClick={() => copy(id, value)}><Copy className="h-4 w-4" />{copied === id ? t("common.copied") : t("sesKeys.copy")}</Button></div>
						</div>)}
						<Button type="button" size="sm" variant="ghost" onClick={() => { setOpen(false); setCreated(null); setCopied(null); }}>{t("common.done")}</Button>
					</div>}
					{error && <p role="alert" className="text-sm text-red-600">{error}</p>}
				</DialogContent>
			</Dialog>
		</div>
		<p className="text-sm text-neutral-500">{t("sesKeys.description")}</p>
		{error && !open && <p role="alert" className="text-sm text-red-600">{error}</p>}
		{!loading && keys.length === 0 && <p className="rounded-2xl bg-white px-5 py-4 text-sm text-neutral-500">{t("sesKeys.none")}</p>}
		<List>
			{keys.map((key) => <ListRow key={key.id} className="px-5 py-4">
				<span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-blue-100 text-blue-700"><KeyRound className="h-5 w-5" /></span>
				<span className="min-w-0 flex-1 space-y-1">
					<strong className="block truncate text-sm font-semibold text-neutral-900">{key.name}</strong>
					<span className="block truncate no-font-mono text-sm text-neutral-500">{key.accessKeyId} · {t("apiKeys.createdOn", { date: formatUserDate(key.createdAt, { dateStyle: "short" }) })} · {key.lastUsedAt ? t("apiKeys.lastUsed", { date: formatUserDate(key.lastUsedAt, { dateStyle: "short" }) }) : t("apiKeys.neverUsed")}</span>
					<span className="block text-xs text-neutral-500">{mailboxLabel(key.mailboxId)} · {key.allowedFrom.length ? key.allowedFrom.join(", ") : t("sesKeys.allAddresses")}</span>
				</span>
				<Button type="button" size="sm" variant="outline" disabled={revokingId === key.id} onClick={() => void revoke(key)}><Trash2 className="h-4 w-4" />{revokingId === key.id ? t("common.revoking") : t("common.revoke")}</Button>
			</ListRow>)}
		</List>
	</section>;
}
