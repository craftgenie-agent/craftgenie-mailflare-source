// CraftGenie fork: the text of mail and notices the system writes itself, in the reader's language.
// English is upstream's wording, unchanged. Other languages fall back to it. These texts live here,
// not in the interface catalogs, because they are written on the server for someone who is not
// looking at a page (an account's owner, an admin, a guest), so no request cookie applies.

type SystemLanguage = "en" | "bg";

/** "bg", "bg-BG" and "BG" read Bulgarian; anything else, or nothing, English. */
function languageOf(locale: string | null | undefined): SystemLanguage {
	return locale?.split("-")[0].toLowerCase() === "bg" ? "bg" : "en";
}

const storage = {
	en: {
		used: (total: string, quota: string) => `${total} of ${quota}`,
		breakdown: (mail: string, drive: string) => `Mail: ${mail}\nDrive: ${drive}`,
		fullSubject: "Your storage is full (100%)",
		warnSubject: (level: number) => `Your storage is ${level}% full`,
		fullText: (email: string, used: string, breakdown: string) => `Your account ${email} has used ${used}.\n\n${breakdown}\n\nNew mail sent to you is now refused and returned to its senders, and Drive uploads are refused. Sending mail still works. Delete mail (and empty Trash) or Drive files, or ask your administrator for more storage.`,
		warnText: (email: string, used: string, level: number, breakdown: string) => `Your account ${email} has used ${used} (${level}% of your storage).\n\n${breakdown}\n\nWhen it is full, new mail sent to you is refused and returned to its senders. Delete mail (and empty Trash) or Drive files, or ask your administrator for more storage.`,
		adminSubject: (account: string) => `Storage full: ${account}`,
		adminText: (account: string, used: string, breakdown: string) => `The account ${account} has used ${used} and reached its storage quota.\n\n${breakdown}\n\nMail delivered over SMTP or Cloudflare Email Routing is now refused with "552 5.2.2 Mailbox full", so senders get a bounce. Mail received through Resend or Amazon SES cannot be refused once the provider accepted it; it is stored anyway, above the quota.\n\nRaise the account's quota under Admin > Accounts > Storage, or ask the user to free up space.`,
	},
	bg: {
		used: (total: string, quota: string) => `${total} от ${quota}`,
		breakdown: (mail: string, drive: string) => `Поща: ${mail}\nФайлове: ${drive}`,
		fullSubject: "Хранилището Ви е запълнено (100%)",
		warnSubject: (level: number) => `Хранилището Ви е запълнено на ${level}%`,
		fullText: (email: string, used: string, breakdown: string) => `Профилът Ви ${email} използва ${used}.\n\n${breakdown}\n\nНовите писма до Вас вече не се приемат и се връщат на подателите. Качването във Файлове също не е възможно. Изпращането на писма работи както досега. Изтрийте писма (и изпразнете Кошчето) или файлове от Файлове. Можете и да поискате повече място от администратора си.`,
		warnText: (email: string, used: string, level: number, breakdown: string) => `Профилът Ви ${email} използва ${used} (${level}% от хранилището Ви).\n\n${breakdown}\n\nКогато хранилището се запълни, новите писма до Вас няма да се приемат и ще се връщат на подателите. Изтрийте писма (и изпразнете Кошчето) или файлове от Файлове. Можете и да поискате повече място от администратора си.`,
		adminSubject: (account: string) => `Хранилището е запълнено: ${account}`,
		adminText: (account: string, used: string, breakdown: string) => `Профилът ${account} използва ${used} и достигна лимита на хранилището си.\n\n${breakdown}\n\nПисмата през SMTP или Cloudflare Email Routing вече се отказват с „552 5.2.2 Mailbox full“, затова подателите получават известие за недоставено писмо. Писмата през Resend или Amazon SES не могат да бъдат отказани, след като доставчикът ги е приел. Те се запазват над лимита.\n\nУвеличете лимита в Администрация > Профили > Хранилище или помолете потребителя да освободи място.`,
	},
};

export function storageNoticeTexts(locale: string | null | undefined) {
	return storage[languageOf(locale)];
}

const adminInvite = {
	en: {
		subject: (appName: string) => `Set up your administrator account for ${appName}`,
		text: (appName: string, link: string, days: number) => [
			`You have been invited to administer ${appName}.`,
			"",
			`Set your password and add a passkey by opening the link below. The link is valid for ${days} days.`,
			"",
			link,
			"",
			"If you did not expect this invitation, do not open the link.",
		].join("\n"),
	},
	bg: {
		subject: (appName: string) => `Настройте администраторския си профил в ${appName}`,
		text: (appName: string, link: string, days: number) => [
			`Поканени сте да управлявате ${appName}.`,
			"",
			`Задайте парола и добавете ключ за достъп (passkey), като отворите връзката по-долу. Връзката е валидна ${days} дни.`,
			"",
			link,
			"",
			"Ако не очаквате тази покана, не отваряйте връзката.",
		].join("\n"),
	},
};

/** The first administrator's invitation, in the language the platform asked for. */
export function adminInviteTexts(locale: string | null | undefined) {
	return adminInvite[languageOf(locale)];
}

const invitation = {
	en: {
		subject: (title: string, update: boolean) => `${update ? "Updated invitation" : "Invitation"}: ${title}`,
		text: (title: string, update: boolean) => (update ? `This event has been updated: ${title}.` : `You are invited to ${title}.`),
	},
	bg: {
		subject: (title: string, update: boolean) => `${update ? "Променена покана" : "Покана"}: ${title}`,
		text: (title: string, update: boolean) => (update ? `Събитието „${title}“ е променено.` : `Поканени сте на „${title}“.`),
	},
};

export function invitationTexts(locale: string | null | undefined) {
	return invitation[languageOf(locale)];
}

const booking = {
	en: {
		subject: "Confirmed: {eventName} with {hostName}",
		body: [
			"Hi {guestName},",
			"",
			"your booking is confirmed: {eventName} with {hostName}.",
			"",
			"When: {when}",
			"Where: {location}",
			"",
			"The attached calendar file adds the meeting to your calendar. Reply to this email if you need to change or cancel it.",
		].join("\n"),
	},
	bg: {
		subject: "Потвърдено: {eventName} с {hostName}",
		body: [
			"Здравейте, {guestName},",
			"",
			"Вашият час е потвърден: {eventName} с {hostName}.",
			"",
			"Кога: {when}",
			"Къде: {location}",
			"",
			"Прикаченият файл добавя срещата в календара Ви. Ако трябва да промените или отмените часа, отговорете на това писмо.",
		].join("\n"),
	},
};

/** The built-in booking confirmation for the guest's language, used where the host left subject or body empty. */
export function bookingConfirmationDefaults(locale: string | null | undefined): { subject: string; body: string } {
	return booking[languageOf(locale)];
}
