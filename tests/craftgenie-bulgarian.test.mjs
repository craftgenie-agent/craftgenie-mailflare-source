// CraftGenie fork: Bulgarian (bg) interface. The catalog has every English key and no other,
// browsers asking for bg get it, the choice is saved per user, dates and weeks follow the
// language, and the mail the system writes itself is worded in the reader's language.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(root, "node_modules", "mailflare-bulgarian-"));
await build({
	stdin: {
		contents: `
			export { locales } from "./src/lib/i18n/locales.ts";
			export { createTranslator } from "./src/lib/i18n/utils.ts";
			export { negotiateLocale, pickRequestLocale, userLocaleToApply } from "./src/lib/i18n/negotiate.ts";
			export { firstDayOfWeek, orderedWeekdays } from "./src/lib/i18n/week.ts";
			export { storageNoticeTexts, invitationTexts, bookingConfirmationDefaults, adminInviteTexts } from "./src/lib/i18n/system-texts.ts";
			export { parseLanguageUpdate } from "./src/app/api/settings/language/utils.ts";
			export { buildBookingConfirmation, formatBookingWhen } from "./src/lib/booking/confirmation-utils.ts";
			export { formatReminderBody } from "./src/lib/calendar/reminder-utils.ts";
		`,
		resolveDir: root,
		sourcefile: "bulgarian-entry.ts",
	},
	outfile: join(dir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
});
const lib = await import(pathToFileURL(join(dir, "entry.mjs")).href);
rmSync(dir, { recursive: true, force: true });

const en = JSON.parse(readFileSync(join(root, "src/lib/i18n/en.json"), "utf8"));
const bgPath = join(root, "public/locales/bg.json");
const bg = existsSync(bgPath) ? JSON.parse(readFileSync(bgPath, "utf8")) : {};
const placeholders = (text) => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]))].sort();

// Values that are the same in Bulgarian: names, codes and examples. Anything else equal to the English is untranslated.
const SAME_AS_ENGLISH = new Set([
	"attachment.pdf", "contacts.emailPlaceholder", "shortcutsHelp.ctrl", "rules.valuePlaceholderEmail", "spamFilter.spamhaus",
	"spamFilter.abusech", "account.mailboxes.inboxPlaceholder", "mailboxes.localPlaceholder", "domains.cloudflareRouting",
	"domains.cloudflareSending", "domains.providerSes", "domains.providerResend", "domains.emailSending", "domains.emailRouting",
	"domains.opt.cfRouting", "domains.opt.cfEmail", "domains.ok", "aws.sandbox", "ses.dkim", "licenses.communityPlan",
	"agentAdmin.cloudflareAi", "agentAdmin.usdPerM", "importPage.imap", "importPage.takeout",
]);

test("bg is registered under its own name", () => {
	assert.equal(lib.locales.bg?.label, "Български");
});

test("the bg catalog has exactly the English keys: none missing, none unused", () => {
	const missing = Object.keys(en).filter((key) => !(key in bg));
	const unused = Object.keys(bg).filter((key) => !(key in en));
	assert.deepEqual(missing, [], "keys missing from public/locales/bg.json");
	assert.deepEqual(unused, [], "keys in public/locales/bg.json that English does not have");
});

test("every bg message is translated and keeps its {placeholders}", () => {
	for (const [key, english] of Object.entries(en)) {
		const value = bg[key];
		assert.ok(typeof value === "string" && value.trim(), `${key} is empty`);
		if (!SAME_AS_ENGLISH.has(key)) assert.notEqual(value, english, `${key} is still English`);
		const allowed = placeholders(english);
		// A plural .one may drop {count} ("едно писмо"); nothing may invent a placeholder.
		if (key.endsWith(".one")) assert.ok(placeholders(value).every((name) => allowed.includes(name)), `${key} uses an unknown {placeholder}`);
		else assert.deepEqual(placeholders(value), allowed, `${key} changes its {placeholders}`);
	}
});

test("bg wording follows the house rules: capital Вие forms, no em dashes", () => {
	const lowercasePolite = /(?<![\p{L}])(ви|вие|вас|ваш[\p{L}]*)(?![\p{L}])/u;
	for (const [key, value] of Object.entries(bg)) {
		assert.ok(!value.includes("—"), `${key} has an em dash`);
		assert.ok(!lowercasePolite.test(value), `${key} has a lowercase polite pronoun: ${value}`);
	}
});

test("bg plurals use one and other", () => {
	const t = lib.createTranslator("bg", bg);
	assert.equal(t("thread.attachmentCount", { count: 1 }), "1 прикачен файл");
	assert.equal(t("thread.attachmentCount", { count: 3 }), "3 прикачени файла");
	assert.equal(t("note.count", { count: 21 }), "21 бележки");
});

test("Accept-Language picks the best registered language", () => {
	assert.equal(lib.negotiateLocale("bg-BG,bg;q=0.9,en-US;q=0.8,en;q=0.7"), "bg");
	assert.equal(lib.negotiateLocale("BG"), "bg");
	assert.equal(lib.negotiateLocale("en-US,en;q=0.9,bg;q=0.8"), "en");
	assert.equal(lib.negotiateLocale("fr;q=0, bg;q=0.5"), "bg");
	assert.equal(lib.negotiateLocale("de-CH"), "de");
	assert.equal(lib.negotiateLocale("pt-br"), "pt-BR");
	assert.equal(lib.negotiateLocale("pt"), "pt-BR");
	assert.equal(lib.negotiateLocale("zh-TW"), null);
	for (const header of [null, undefined, "", "*", "xx-YY", "bg;q=0"]) assert.equal(lib.negotiateLocale(header), null, String(header));
});

test("a chosen language wins over the browser's, and English is the last resort", () => {
	assert.equal(lib.pickRequestLocale("en", "bg-BG,bg"), "en");
	assert.equal(lib.pickRequestLocale(undefined, "bg-BG,bg;q=0.9"), "bg");
	assert.equal(lib.pickRequestLocale("not-a-locale", "bg-BG"), "bg");
	assert.equal(lib.pickRequestLocale(undefined, null), "en");
	assert.equal(lib.pickRequestLocale(undefined, "xx"), "en");
});

test("a signed-in user's saved language is applied when it differs from the page", () => {
	assert.equal(lib.userLocaleToApply("bg", "en"), "bg");
	assert.equal(lib.userLocaleToApply("bg", "bg"), null);
	assert.equal(lib.userLocaleToApply(null, "en"), null);
	assert.equal(lib.userLocaleToApply("xx", "en"), null);
});

test("Settings saves a registered language, or none", () => {
	assert.deepEqual(lib.parseLanguageUpdate({ locale: "bg" }), { locale: "bg" });
	assert.deepEqual(lib.parseLanguageUpdate({ locale: null }), { locale: null });
	assert.equal(lib.parseLanguageUpdate({ locale: "xx" }), null);
	assert.equal(lib.parseLanguageUpdate({ locale: 5 }), null);
	assert.equal(lib.parseLanguageUpdate(null), null);
});

test("the users table stores the language in every dialect", () => {
	const schema = readFileSync(join(root, "src/db/schema/index.ts"), "utf8");
	assert.match(schema, /locale: text\("locale"\)/);
	for (const directory of ["drizzle/migrations", "drizzle/migrations-pg", "drizzle/migrations-mysql"]) {
		const sql = readdirSync(join(root, directory)).filter((name) => name.endsWith(".sql")).map((name) => readFileSync(join(root, directory, name), "utf8")).join("\n");
		assert.match(sql, /ALTER TABLE [`"]users[`"] ADD (COLUMN )?[`"]locale[`"]/, directory);
	}
});

test("weeks start on Monday in Bulgarian and stay on Sunday in English", () => {
	assert.equal(lib.firstDayOfWeek("bg"), 1);
	assert.equal(lib.firstDayOfWeek("en"), 0);
	assert.equal(lib.firstDayOfWeek(undefined), 0);
	assert.deepEqual(lib.orderedWeekdays(1), [1, 2, 3, 4, 5, 6, 0]);
	assert.deepEqual(lib.orderedWeekdays(0), [0, 1, 2, 3, 4, 5, 6]);
});

test("Bulgarian dates read „27 ноември 2026 г.“ with 24-hour time", () => {
	const start = new Date("2026-11-27T08:00:00Z");
	const end = new Date("2026-11-27T08:30:00Z");
	const when = lib.formatBookingWhen(start, end, "Europe/Sofia", "bg");
	assert.ok(when.includes("27 ноември 2026 г."), when);
	assert.ok(when.includes("10:00–10:30"), when);
	const reminder = lib.formatReminderBody(start, "Europe/Sofia", "Офис", "bg");
	assert.ok(reminder.includes("10:00") && !/AM|PM/.test(reminder) && reminder.endsWith(" · Офис"), reminder);
	assert.ok(/AM/.test(lib.formatReminderBody(start, "Europe/Sofia", "")), "English stays as before");
});

test("storage notices are written in the account's language", () => {
	const bgTexts = lib.storageNoticeTexts("bg");
	assert.equal(bgTexts.warnSubject(80), "Хранилището Ви е запълнено на 80%");
	assert.equal(bgTexts.fullSubject, "Хранилището Ви е запълнено (100%)");
	assert.ok(bgTexts.warnText("ana@example.com", "8 GB от 10 GB", 80, bgTexts.breakdown("6 GB", "2 GB")).includes("Файлове: 2 GB"));
	const enTexts = lib.storageNoticeTexts(null);
	assert.equal(enTexts.warnSubject(95), "Your storage is 95% full");
	assert.equal(enTexts.adminSubject("ana@example.com"), "Storage full: ana@example.com");
	assert.equal(lib.storageNoticeTexts("bg-BG").adminSubject("ana@example.com"), "Хранилището е запълнено: ana@example.com");
});

test("the first administrator's invitation is worded in the platform's language", () => {
	const bgMail = lib.adminInviteTexts("bg-BG");
	assert.match(bgMail.subject("CraftGenie Mail"), /Настройте/);
	const text = bgMail.text("CraftGenie Mail", "https://mail.example.com/reset-password?token=t", 7);
	assert.ok(text.includes("https://mail.example.com/reset-password?token=t"), text);
	assert.ok(text.includes("7 дни"), text);
	assert.ok(!text.includes("—"), "no em dash");
	const enMail = lib.adminInviteTexts(null);
	assert.match(enMail.subject("CraftGenie Mail"), /^Set up your administrator account for/);
	assert.ok(enMail.text("CraftGenie Mail", "link", 7).includes("valid for 7 days"));
});

test("calendar invitations are worded in the organiser's language", () => {
	assert.equal(lib.invitationTexts("bg").subject("Планиране", false), "Покана: Планиране");
	assert.equal(lib.invitationTexts("bg").subject("Планиране", true), "Променена покана: Планиране");
	assert.equal(lib.invitationTexts("en").subject("Planning", true), "Updated invitation: Planning");
	assert.equal(lib.invitationTexts(undefined).text("Planning", false), "You are invited to Planning.");
});

test("a booking confirmation follows the guest's browser language", () => {
	const content = { eventName: "Консултация", hostName: "Мария", guestName: "Иван", location: "Офис", notes: "", startsAt: new Date("2026-11-27T08:00:00Z"), endsAt: new Date("2026-11-27T08:30:00Z"), timeZone: "Europe/Sofia" };
	const bgMail = lib.buildBookingConfirmation(content, "bg-BG");
	assert.equal(bgMail.subject, "Потвърдено: Консултация с Мария");
	assert.ok(bgMail.text.startsWith("Здравейте, Иван,"), bgMail.text);
	assert.ok(bgMail.text.includes("27 ноември 2026 г."), bgMail.text);
	const enMail = lib.buildBookingConfirmation(content, "en-GB");
	assert.equal(enMail.subject, "Confirmed: Консултация with Мария");
	const custom = lib.buildBookingConfirmation(content, "bg-BG", { subject: "Записан час: {eventName}", body: "" });
	assert.equal(custom.subject, "Записан час: Консултация", "a host's own template is kept as written");
	assert.equal(lib.bookingConfirmationDefaults("bg").subject, "Потвърдено: {eventName} с {hostName}");
});
