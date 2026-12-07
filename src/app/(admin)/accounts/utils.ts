import type { Account } from "./types";
import { getDisplayLocale } from "@/lib/time/utils";

// In the interface language (CraftGenie fork); the browser default without a page (tests, server).
const accountDateOptions: Intl.DateTimeFormatOptions = {
	month: "short",
	day: "numeric",
	year: "numeric",
};

const accountDateTimeOptions: Intl.DateTimeFormatOptions = {
	month: "short",
	day: "numeric",
	year: "numeric",
	hour: "numeric",
	minute: "2-digit",
};

export function getAccountInitials(account: Pick<Account, "name" | "email">): string {
	const source = account.name.trim() || account.email;
	return source.slice(0, 1).toUpperCase();
}

export function getAccountMailbox(account: Pick<Account, "localPart" | "hostname" | "email">): string {
	if (account.localPart && account.hostname) return `${account.localPart}@${account.hostname}`;
	return account.email;
}

export function formatAccountDate(value: string): string {
	return new Intl.DateTimeFormat(getDisplayLocale(), accountDateOptions).format(new Date(value));
}

export function formatAccountDateTime(value: string): string {
	return new Intl.DateTimeFormat(getDisplayLocale(), accountDateTimeOptions).format(new Date(value));
}
