# Interface languages

Mailflare defaults to English and ships 35 interface languages. Visitors switch language from the homepage or sign-in page, and signed-in users can set it under **Settings → Account → General**, next to their time zone.

## Current coverage

| Region | Languages (code) |
| --- | --- |
| Europe | English (`en`), Български (`bg`), Español (`es`), Français (`fr`), Deutsch (`de`), Italiano (`it`), Nederlands (`nl`), Polski (`pl`), Українська (`uk`), Русский (`ru`), Türkçe (`tr`), Português (Brasil) (`pt-BR`), Português (Portugal) (`pt-PT`) |
| South Asia | हिन्दी (`hi`), বাংলা (`bn`), मराठी (`mr`), తెలుగు (`te`), தமிழ் (`ta`), ગુજરાતી (`gu`), ಕನ್ನಡ (`kn`), മലയാളം (`ml`), ਪੰਜਾਬੀ (`pa`), සිංහල (`si`), اردو (`ur`, right-to-left) |
| Middle East | العربية (`ar`, right-to-left), فارسی (`fa`, right-to-left) |
| East and Southeast Asia | 中文（简体）(`zh-CN`), 日本語 (`ja`), 한국어 (`ko`), Bahasa Indonesia (`id`), Bahasa Melayu (`ms`), Tiếng Việt (`vi`), ไทย (`th`) |
| Africa | Kiswahili (`sw`), Hausa (`ha`) |

Every catalog covers the whole interface. Email content, custom folder and mailbox names stay user content, and selecting a language does not change routes or system-folder identifiers. Dates and times are formatted for the selected language (see "CraftGenie fork: Bulgarian" below). Catalogs for languages added most recently were translated without native-speaker review, so wording may need polish; corrections are welcome as pull requests.

## Preference and rendering

The selection applies immediately and is saved in the host-only `mailflare-locale` cookie for one year (`Path=/`, `SameSite=Lax`, `Secure` on HTTPS). It is a browser preference shared across accounts on the same installation. If cookies are blocked, the current selection works until the page is reloaded.

The root layout reads the cookie with `await cookies()`, validates it against the locale registry, and uses the same value for `<html lang>` and the client language provider. This makes pages use request-time rendering, including otherwise static pages. A missing or unsupported cookie falls back to the browser's `Accept-Language` (CraftGenie fork), then to English. Client navigation preserves the provider state; reloading or opening a new tab restores the cookie selection. This version does not synchronize changes into tabs that are already open.

## Adding translations

Catalogs are flat JSON objects. English (`src/lib/i18n/en.json`) is bundled and defines `TranslationKey` and `Messages`; registered catalogs must contain all English keys with string values (plural variants may add categories). Add new English keys and update registered translations together. `translate()` retains a per-key English fallback.

To add another language:

1. Copy `src/lib/i18n/en.json` to `public/locales/<code>.json`, for example `public/locales/es.json`, and translate its values without changing the keys.
2. Register it in `src/lib/i18n/locales.ts` with its BCP 47 locale code and native display name:

   ```ts
   // Inside locales:
   es: { label: "Español" },
   ```

That is the only registration point. The `Locale` type, supported-locale validation, cookie handling, server-rendered HTML and selector options all derive from it. No provider, layout, selector or utility changes are needed. English remains the default. For a right-to-left language add `dir: "rtl"` to the entry; the layout and provider then set `<html dir>`. English ships in the main bundle; every other catalog is a static asset loaded on demand (the browser fetches `/locales/<code>.json`, server rendering reads it through the `ASSETS` binding), so catalogs do not count toward the Worker's 3 MiB Free-plan size limit. Locale-specific date formatting is not part of this system.

Client components use `useLanguage().t(key, vars?)`; server code uses `createTranslator(locale)` from `src/lib/i18n/utils.ts`, which returns the same function. Strings interpolate `{name}` placeholders from `vars`. For plurals, add `key.one`, `key.other` (and any other CLDR categories the language needs, such as `few` for Polish, Ukrainian and Arabic) to the catalog, then call `t("key", { count })`; the variant is picked with `Intl.PluralRules`, falling back to the bare key. The dialog close button uses the translated `navigation.close` automatically.

 Keep routes, storage keys, permission checks, API values and user content independent of translated display text. Extend coverage gradually rather than replacing strings throughout the app in one change.

Run `node --test tests/i18n.test.mjs` for catalog parity, fallback, cookie attributes, selector labels, server rendering and root-layout locale agreement. An isolated test registers an extra language and verifies that resolution, translations, cookie persistence, selector options and SSR pick it up without changing any consumers. Also run lint, `npx tsc --noEmit` and the applicable build when changing the integration.

## CraftGenie fork: Bulgarian

Bulgarian (`bg`, `public/locales/bg.json`) covers every English key. `tests/craftgenie-bulgarian.test.mjs` fails when a key is missing or unused, when a message is still English, when a `{placeholder}` changes, and on lowercase polite pronouns or em dashes. When you add an English key, add its Bulgarian text in the same change.

- **Which language a page gets.** A language chosen in Settings → Account → General is saved on the account (`users.locale`) and applied at every sign-in, on any browser. Without a saved choice the `mailflare-locale` cookie decides, then the browser's `Accept-Language` (`negotiateLocale` in `src/lib/i18n/negotiate.ts`), then English. Public booking pages have no account, so they follow the visitor's cookie or browser.
- **Dates.** They come from `Intl` for the interface language: „27 ноември 2026 г.“, 24-hour time. Weeks in Calendar start on Monday in Bulgarian (`src/lib/i18n/week.ts`, from the browser's week data where it has it).
- **Plurals.** Bulgarian has `one` and `other`. A count string without plural forms uses the "Label: {count}" shape ("Избрани: {count}"), which reads right for any number.
- **Mail the system writes itself** (storage warnings, the admin's storage alert, calendar invitations, calendar reminders, the default booking confirmation) is worded in the reader's language: the account's saved language, or the guest's browser for bookings. The texts are in `src/lib/i18n/system-texts.ts`. A host's own booking template is sent as written.
- **Still English:** error messages written by the server (API answers such as "Choose a valid timezone"), the SMTP refusal `552 5.2.2 Mailbox full` (read by the sending server), and the assistant's replies, which follow the language the user writes in.

### Bulgarian glossary

Use these words in the app and in marketing texts, so a button named in a guide is the button the user sees.

| English | Bulgarian |
|---|---|
| Inbox | Входящи |
| Sent | Изпратени |
| Drafts | Чернови |
| Trash | Кошче |
| Spam | Спам |
| Archive (folder) / archive (action) | Архив / Архивиране |
| Starred | Със звезда |
| Snoozed | Отложени |
| Scheduled | Насрочени |
| Compose | Ново писмо |
| Reply / Reply all / Forward | Отговор / Отговор до всички / Препращане |
| Attachments | Прикачени файлове |
| Drive | Файлове |
| Drive → Attachments | Файлове → Прикачени файлове |
| Settings | Настройки |
| Import / Export | Импортиране / Експортиране |
| Calendar | Календар |
| Contacts | Контакти |
| Bookings / booking page | Записване на час / страница за записване |
| Folder / Label | Папка / Етикет |
| Mailbox / Alias | Пощенска кутия / Псевдоним |
| Account | Профил |
| Sign in / Sign out | Вход / Изход ("Влезте в профила си") |
| Passkey | Ключ за достъп |
| Two-step verification | Двустъпково удостоверяване |
| Storage / quota | Хранилище / лимит |
| AI assistant | AI асистент |
| Admin (section) | Администрация |
| Backup | Резервно копие |

**Why "Файлове" and not "Drive".** Bulgarian users read "Файлове" at once; "Drive" is an English word, and Google's own Bulgarian name ("Диск") would suggest a hard disk or Google's product. It is the name of the section, so it keeps its capital letter inside sentences: „Запазване във Файлове“.

**House rules.** Polite address with a capital letter everywhere: Вие, Ви, Вас, Ваш (also in buttons and messages: „Вашата поща“, „Влезте в профила си“). Short action buttons are verbal nouns, as in Gmail's Bulgarian interface („Запазване“, „Изпращане“, „Изтриване“); sentences that ask the user to act use the polite imperative („Изберете папка“). No em dashes, short sentences, Bulgarian quotation marks „…“. Brand and product names stay as they are (CraftGenie Mail, Cloudflare, Amazon SES).
