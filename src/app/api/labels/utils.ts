import { NextResponse } from "next/server";

const STATUS: Record<string, number> = { invalid: 400, invalid_label: 400, duplicate: 409, forbidden: 403, not_found: 404, unsupported: 400, already_running: 409 };
const MESSAGE: Record<string, string> = {
	invalid: "Invalid label",
	invalid_label: "Unknown label for this message",
	duplicate: "A label with this name already exists",
	forbidden: "You cannot change this label",
	not_found: "Not found",
	unsupported: "This rule cannot be applied to existing mail",
	already_running: "This rule is already being applied",
};

/** The JSON error response for a label or rule library error code. */
export function labelErrorResponse(error: string) {
	return NextResponse.json({ error: MESSAGE[error] ?? error, code: error }, { status: STATUS[error] ?? 400 });
}

export async function readJson(request: Request): Promise<Record<string, unknown>> {
	const body = await request.json().catch(() => null);
	return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

export function stringList(value: unknown, max = 500): string[] | null {
	if (!Array.isArray(value) || value.length > max || value.some((item) => typeof item !== "string" || !item)) return null;
	return value as string[];
}
