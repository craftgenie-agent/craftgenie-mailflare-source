import type { TranslationKey } from "@/lib/i18n/types";

/**
 * The assistant's starting prompts for the page it is open on (CraftGenie fork, #28). Mail pages
 * keep upstream's two sets (an open email, or the mailbox); other apps suggest work their own tools
 * can do. A prompt with `fill` needs a detail from the user ("Schedule a meeting with…"), so the
 * panel puts it in the input instead of sending it.
 */

export type AgentPageApp = "mail" | "calendar" | "booking" | "contacts" | "drive";

export type WelcomePromptIcon = "summary" | "reply" | "actions" | "schedule" | "free" | "meeting" | "upcoming" | "search" | "people" | "files" | "attachments";

export type WelcomePrompt = {
	labelKey: TranslationKey;
	detailKey: TranslationKey;
	/** Sent to the model as the user's message; English, like the rest of the model's instructions. */
	prompt: string;
	icon: WelcomePromptIcon;
	fill?: boolean;
};

const PAGE_APPS: [RegExp, AgentPageApp][] = [
	[/^\/calendar(?:\/|$)/, "calendar"],
	[/^\/booking(?:\/|$)/, "booking"],
	[/^\/contacts(?:\/|$)/, "contacts"],
	[/^\/drive(?:\/|$)/, "drive"],
];

export function agentPageApp(pathname: string): AgentPageApp {
	return PAGE_APPS.find(([pattern]) => pattern.test(pathname))?.[1] ?? "mail";
}

export function welcomePromptsFor(pathname: string, openEmailId: string | null): WelcomePrompt[] {
	const app = agentPageApp(pathname);
	if (app === "calendar") return [
		{ labelKey: "agent.welcome.calendarWeek", detailKey: "agent.welcome.calendarWeekDetail", prompt: "What's on my schedule this week?", icon: "schedule" },
		{ labelKey: "agent.welcome.calendarFree", detailKey: "agent.welcome.calendarFreeDetail", prompt: "Find a free one-hour slot for a meeting in the next few working days.", icon: "free" },
		{ labelKey: "agent.welcome.calendarMeeting", detailKey: "agent.welcome.calendarMeetingDetail", prompt: "Schedule a meeting with ", icon: "meeting", fill: true },
	];
	if (app === "booking") return [
		{ labelKey: "agent.welcome.bookingPages", detailKey: "agent.welcome.bookingPagesDetail", prompt: "List my booking pages with their duration, bookable hours and whether they are on.", icon: "schedule" },
		{ labelKey: "agent.welcome.bookingUpcoming", detailKey: "agent.welcome.bookingUpcomingDetail", prompt: "Which bookings do I have in the next two weeks?", icon: "upcoming" },
		{ labelKey: "agent.welcome.bookingHours", detailKey: "agent.welcome.bookingHoursDetail", prompt: "Change the bookable hours of my booking page ", icon: "free", fill: true },
	];
	if (app === "contacts") return [
		{ labelKey: "agent.welcome.contactsFind", detailKey: "agent.welcome.contactsFindDetail", prompt: "Find the contact ", icon: "search", fill: true },
		{ labelKey: "agent.welcome.contactsAdd", detailKey: "agent.welcome.contactsAddDetail", prompt: "Add a contact: ", icon: "meeting", fill: true },
		{ labelKey: "agent.welcome.contactsFromMail", detailKey: "agent.welcome.contactsFromMailDetail", prompt: "Read my latest email and add its sender and the other people in it to my contacts.", icon: "people" },
	];
	if (app === "drive") return [
		{ labelKey: "agent.welcome.driveFind", detailKey: "agent.welcome.driveFindDetail", prompt: "Find the file ", icon: "search", fill: true },
		{ labelKey: "agent.welcome.driveRecent", detailKey: "agent.welcome.driveRecentDetail", prompt: "Which files in my Drive changed most recently? Give me links to them.", icon: "files" },
		{ labelKey: "agent.welcome.driveSave", detailKey: "agent.welcome.driveSaveDetail", prompt: "Save the attachments from my latest email with attachments to my Drive.", icon: "attachments" },
	];
	if (openEmailId) return [
		{ labelKey: "agent.welcome.sumThis", detailKey: "agent.welcome.sumThisDetail", prompt: `Read the thread containing email ${openEmailId} and summarize its key points.`, icon: "summary" },
		{ labelKey: "agent.welcome.reply", detailKey: "agent.welcome.replyDetail", prompt: `Read the thread containing email ${openEmailId} and draft a reply.`, icon: "reply" },
		{ labelKey: "agent.welcome.actionsThis", detailKey: "agent.welcome.actionsThisDetail", prompt: `Read the thread containing email ${openEmailId} and list the action items.`, icon: "actions" },
	];
	return [
		{ labelKey: "agent.welcome.sumRecent", detailKey: "agent.welcome.sumRecentDetail", prompt: "Summarize my recent email in this mailbox.", icon: "summary" },
		{ labelKey: "agent.welcome.reply", detailKey: "agent.welcome.replyDetail", prompt: "Read my latest email and draft a reply.", icon: "reply" },
		{ labelKey: "agent.welcome.actions", detailKey: "agent.welcome.actionsDetail", prompt: "Find action items in my recent email.", icon: "actions" },
	];
}
