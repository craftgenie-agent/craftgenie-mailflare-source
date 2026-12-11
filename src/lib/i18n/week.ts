// CraftGenie fork: the first day of the week for an interface language (0 = Sunday, 1 = Monday).

type WeekInfoLocale = Intl.Locale & { getWeekInfo?: () => { firstDay: number }; weekInfo?: { firstDay: number } };

// For browsers without Intl week data. Languages missing here keep upstream's Sunday.
const MONDAY_FIRST = new Set(["bg"]);

export function firstDayOfWeek(locale: string | null | undefined): number {
	if (!locale) return 0;
	try {
		const info = new Intl.Locale(locale) as WeekInfoLocale;
		const first = info.getWeekInfo?.().firstDay ?? info.weekInfo?.firstDay;
		// Intl counts Monday = 1 ... Sunday = 7.
		if (typeof first === "number" && first >= 1 && first <= 7) return first % 7;
	} catch {
		// Not a valid tag; fall through.
	}
	return MONDAY_FIRST.has(locale.split("-")[0].toLowerCase()) ? 1 : 0;
}

/** The seven weekday numbers (0 = Sunday) in display order, starting at `first`. */
export function orderedWeekdays(first: number): (0 | 1 | 2 | 3 | 4 | 5 | 6)[] {
	return Array.from({ length: 7 }, (_, index) => ((first + index) % 7) as 0 | 1 | 2 | 3 | 4 | 5 | 6);
}

/** Days from `weekday` (0 = Sunday) back to the start of its week. */
export function daysSinceWeekStart(weekday: number, first: number): number {
	return (weekday - first + 7) % 7;
}
