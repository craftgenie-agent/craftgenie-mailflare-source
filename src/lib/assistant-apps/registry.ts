import { z } from "zod";
import type { SessionUser } from "@/lib/auth/types";
import { BOOKING_TOOLS } from "@/lib/booking/tools";
import { CONTACT_TOOLS } from "@/lib/contacts/tools";
import { DRIVE_TOOLS } from "@/lib/drive/tools";
import type { AppToolContext, AppToolDefinition, AssistantApp } from "./types";

/** Every app tool the assistant and MCP share (CraftGenie fork, #28). */
export const APP_TOOLS: AppToolDefinition[] = [...BOOKING_TOOLS, ...CONTACT_TOOLS, ...DRIVE_TOOLS];

export const appToolScope = (tool: Pick<AppToolDefinition, "app" | "access">) => `mcp:${tool.app}-${tool.access}`;

/** Booking lives in the Calendar app, which an admin can switch off per user, as Drive. */
export function appEnabledFor(user: Pick<SessionUser, "calendarEnabled" | "driveEnabled">, app: AssistantApp): boolean {
	if (app === "booking") return !!user.calendarEnabled;
	if (app === "drive") return user.driveEnabled !== false;
	return true;
}

export function invalidInputMessage(error: unknown): string {
	return error instanceof z.ZodError
		? `Invalid input: ${error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`
		: error instanceof Error ? error.message : "Tool failed";
}

/** Validates the input and runs the tool; the app's own checks (access, approval) are in `run`. */
export async function runAppTool(context: AppToolContext, tool: AppToolDefinition, rawInput: unknown): Promise<unknown> {
	if (!appEnabledFor(context.user, tool.app)) throw new Error(tool.app === "drive" ? "Drive is disabled for this account" : "Calendar is disabled for this account");
	if (tool.mailbox && !context.mailboxId) throw new Error("Pass mailboxId");
	const input = tool.schema.parse(rawInput ?? {});
	return tool.run(context, input as never);
}
