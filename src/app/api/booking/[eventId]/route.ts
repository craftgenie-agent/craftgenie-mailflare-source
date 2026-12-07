import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { bookingEvents } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth/cookies";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { parseBookingEventInput } from "@/lib/booking/utils";
import { getEnv } from "@/lib/cloudflare";
import { calendarAccessError } from "@/lib/calendar/api-auth";
import type { BookingEventRouteContext } from "./types";
import { updateBookingEvent } from "@/lib/booking/events";
import { parseConfirmationTemplateInput } from "@/lib/booking/confirmation-utils";

export async function PATCH(request: Request, { params }: BookingEventRouteContext) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const denied = calendarAccessError(user);
	if (denied) return denied;
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const body = await request.json().catch(() => null);
	const input = parseBookingEventInput(body);
	if (!input) return NextResponse.json({ error: "Enter valid booking details and availability." }, { status: 400 });
	const confirmation = parseConfirmationTemplateInput(body);
	if (confirmation === null) return NextResponse.json({ error: "Check the confirmation email's subject and message." }, { status: 400 });
	const { eventId } = await params;
	// CraftGenie fork (#28): the same save as an approved assistant change.
	const result = await updateBookingEvent(env, user, eventId, input, confirmation);
	return result.ok ? NextResponse.json({ event: result.event }) : NextResponse.json({ error: result.error }, { status: result.status });
}

export async function DELETE(request: Request, { params }: BookingEventRouteContext) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const denied = calendarAccessError(user);
	if (denied) return denied;
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const { eventId } = await params;
	const [event] = await getDb(env).delete(bookingEvents).where(and(eq(bookingEvents.id, eventId), eq(bookingEvents.userId, user.id))).returning();
	return event ? NextResponse.json({ ok: true }) : NextResponse.json({ error: "Booking event not found" }, { status: 404 });
}
