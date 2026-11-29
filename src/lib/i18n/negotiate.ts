// CraftGenie fork: which interface language a request gets when the visitor has not chosen one.
import { DEFAULT_LOCALE, locales, supportedLocales } from "./locales";
import type { Locale } from "./types";

const isLocale = (value: unknown): value is Locale => typeof value === "string" && Object.hasOwn(locales, value);

/** The registered locale for one language tag: exact (any case), then the bare language, then a region of it ("pt" -> "pt-BR"). */
function matchTag(tag: string): Locale | null {
	const lower = tag.toLowerCase();
	const exact = supportedLocales.find((locale) => locale.toLowerCase() === lower);
	if (exact) return exact;
	const [language, ...rest] = lower.split("-");
	const base = supportedLocales.find((locale) => locale.toLowerCase() === language);
	if (base) return base;
	// A bare "pt" may take a regional catalog; "zh-TW" must not become "zh-CN".
	if (rest.length) return null;
	return supportedLocales.find((locale) => locale.toLowerCase().startsWith(`${language}-`)) ?? null;
}

/** The best registered locale for an Accept-Language header ("bg-BG,bg;q=0.9,en;q=0.8" -> "bg"), or null. */
export function negotiateLocale(acceptLanguage: string | null | undefined): Locale | null {
	if (!acceptLanguage) return null;
	const ranges = acceptLanguage.split(",").map((part, index) => {
		const [tag, ...params] = part.trim().split(";");
		const q = params.map((param) => /^\s*q=([\d.]+)\s*$/i.exec(param)?.[1]).find((value) => value !== undefined);
		return { tag: tag.trim(), q: q === undefined ? 1 : Number(q), index };
	}).filter((range) => range.tag && range.tag !== "*" && range.q > 0 && Number.isFinite(range.q));
	ranges.sort((a, b) => b.q - a.q || a.index - b.index);
	for (const range of ranges) {
		const match = matchTag(range.tag);
		if (match) return match;
	}
	return null;
}

/** The visitor's chosen language (the preference cookie), else their browser's, else English. */
export function pickRequestLocale(cookieValue: string | null | undefined, acceptLanguage: string | null | undefined): Locale {
	if (isLocale(cookieValue)) return cookieValue;
	return negotiateLocale(acceptLanguage) ?? DEFAULT_LOCALE;
}

/** The language saved on the signed-in account, when it should replace the one the page shows; otherwise null. */
export function userLocaleToApply(saved: string | null | undefined, current: string | null | undefined): Locale | null {
	return isLocale(saved) && saved !== current ? saved : null;
}
