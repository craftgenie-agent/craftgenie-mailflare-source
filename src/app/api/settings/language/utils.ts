import { locales } from "@/lib/i18n/locales";
import type { Locale } from "@/lib/i18n/types";

/** `{ locale }` from Settings: a registered language, or null to follow the browser again. Anything else is refused. */
export function parseLanguageUpdate(body: unknown): { locale: Locale | null } | null {
	if (!body || typeof body !== "object" || !("locale" in body)) return null;
	const { locale } = body as { locale: unknown };
	if (locale === null) return { locale: null };
	return typeof locale === "string" && Object.hasOwn(locales, locale) ? { locale: locale as Locale } : null;
}
