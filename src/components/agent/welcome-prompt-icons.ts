import { CalendarClock, CalendarDays, Clock, FileText, HardDrive, ListChecks, Paperclip, PenLine, Search, UserPlus, Users } from "@/components/icons";
import type { WelcomePromptIcon } from "./welcome-prompts-utils";

/** The icon of each starting prompt (CraftGenie fork, #28); kept apart so the prompt list stays testable without React. */
export const WELCOME_PROMPT_ICONS: Record<WelcomePromptIcon, typeof FileText> = {
	summary: FileText,
	reply: PenLine,
	actions: ListChecks,
	schedule: CalendarDays,
	free: CalendarClock,
	meeting: UserPlus,
	upcoming: Clock,
	search: Search,
	people: Users,
	files: HardDrive,
	attachments: Paperclip,
};
