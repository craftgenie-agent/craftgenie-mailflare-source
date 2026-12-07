import { expect as baseExpect, test, type APIRequestContext, type Page } from "@playwright/test";

// The Node runtime compiles pages on first request, so the first sign-in and the
// first list render can take longer than Playwright's 30 second default.
const expect = baseExpect.configure({ timeout: 30_000 });
test.setTimeout(180_000);

/**
 * A mixed label view (CraftGenie fork): the demo `support` mailbox has a received
 * message from Maya Chen and one sent to her. Both get the same label, and the list
 * must say which is which, in English and Bulgarian. Search runs within the label
 * view, so its results mix directions too.
 */
const EMAIL = "admin@example.com";
const PASSWORD = "demo-password-change-me";
const screenshotOnly = process.env.SCREENSHOT_ONLY === "1";
const screenshotPrefix = process.env.SCREENSHOT_PREFIX ?? "after";
// The Node runtime applies its migrations at start; only the Workers dev server needs
// /api/setup/prepare to create the schema first.
const skipPrepare = process.env.E2E_SKIP_PREPARE === "1";

/**
 * A reload shows the app's splash overlay over the list for a moment. The list is
 * already in the DOM behind it, so wait for the overlay to fade before the shot,
 * or the image is the splash rather than the label view.
 */
async function waitForRenderedList(page: Page) {
	// The overlay fades out over 300ms, so wait for the computed opacity, not the
	// class that starts the fade.
	await expect.poll(
		() => page.locator(".splash-overlay").evaluate((element) => {
			const style = window.getComputedStyle(element);
			return style.display === "none" || Number(style.opacity) === 0;
		}),
		{ timeout: 30_000 },
	).toBe(true);
	await expect(page.locator('[role="listitem"]').first()).toBeVisible();
}

/** The left edge of every row's icon slot, in row order. */
async function iconSlotLefts(page: Page): Promise<number[]> {
	return page.locator('[role="listitem"] [data-message-icon]').evaluateAll((nodes) =>
		nodes.map((node) => Math.round(node.getBoundingClientRect().left)),
	);
}

/**
 * Every row's icon sits in one fixed-width slot, so a thread, a sent row and a
 * received row must all put their icon at the same x. A star control padded wider
 * than the column was what pushed some label-view rows to the right. Sent holds a
 * single row in the demo, so a list only has to have one slot; the caller compares
 * that x with the label view's.
 */
async function expectIconColumnAligned(page: Page) {
	const lefts = await iconSlotLefts(page);
	expect(lefts.length, "rows with an icon slot").toBeGreaterThan(0);
	expect(new Set(lefts).size, `icon slots at ${lefts.join(", ")}`).toBe(1);
}

/** The pull request's before/after images: the label view in Bulgarian, light and dark, wide and narrow, plus Sent and Inbox for alignment. */
async function captureScreenshots(page: Page, prefix: string) {
	const labelUrl = page.url();
	const origin = new URL(labelUrl).origin;
	await page.context().addCookies([{ name: "mailflare-locale", value: "bg", url: origin }]);
	await page.reload();
	await waitForRenderedList(page);
	await page.evaluate(() => localStorage.setItem("mailflare-theme", "light"));
	await page.reload();
	await waitForRenderedList(page);
	await page.screenshot({ path: `test-results/message-direction/label-${prefix}-light.png`, fullPage: true });
	for (const [name, path] of [["sent", "/sent"], ["inbox", "/inbox"]] as const) {
		await page.goto(new URL(path, origin).href);
		await waitForRenderedList(page);
		await page.screenshot({ path: `test-results/message-direction/${name}-${prefix}-light.png`, fullPage: true });
	}
	// The narrow (card) label view on a phone, where the chips move under the preview.
	await page.goto(labelUrl);
	await page.setViewportSize({ width: 390, height: 844 });
	await waitForRenderedList(page);
	await page.screenshot({ path: `test-results/message-direction/label-narrow-${prefix}-light.png`, fullPage: true });
	await page.evaluate(() => localStorage.setItem("mailflare-theme", "dark"));
	await page.reload();
	await waitForRenderedList(page);
	await page.screenshot({ path: `test-results/message-direction/label-narrow-${prefix}-dark.png`, fullPage: true });
	// The wide label view, dark.
	await page.setViewportSize({ width: 1280, height: 720 });
	await page.goto(labelUrl);
	await page.evaluate(() => localStorage.setItem("mailflare-theme", "dark"));
	await page.reload();
	await waitForRenderedList(page);
	await page.screenshot({ path: `test-results/message-direction/label-${prefix}-dark.png`, fullPage: true });
}

async function prepareDatabase(request: APIRequestContext) {
	const response = await request.post("/api/setup/prepare");
	if (response.status() === 403) return;
	const body = await response.json().catch(() => null);
	expect(response.ok(), `POST /api/setup/prepare returned ${response.status()}: ${JSON.stringify(body)}`).toBe(true);
	expect(body?.checks?.every((check: { configured: boolean }) => check.configured)).toBe(true);
}

async function resetDemo(request: APIRequestContext) {
	const response = await request.post("/api/seed?reset=1");
	const body = await response.json().catch(() => null);
	expect(response.ok(), `POST /api/seed?reset=1 returned ${response.status()}: ${JSON.stringify(body)}`).toBe(true);
	expect(body?.ok).toBe(true);
}

async function login(page: Page) {
	await page.goto("/login");
	await page.waitForLoadState("networkidle");
	await page.getByLabel("Email").fill(EMAIL);
	await page.getByLabel("Password").fill(PASSWORD);
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	await page.waitForURL("**/inbox", { timeout: 120_000 });
}

type MessageRow = { id: string; direction: string; status: string; fromAddr: string; toAddr: string; subject: string | null };

test.beforeAll(async ({ request }) => {
	if (!skipPrepare) await prepareDatabase(request);
	await resetDemo(request);
});

test.afterAll(async ({ request }) => {
	await resetDemo(request);
});

test("a label view separates sent from received mail, in English and Bulgarian", async ({ page }) => {
	await login(page);
	const mailboxResponse = await page.request.get("/api/mailboxes");
	expect(mailboxResponse.ok()).toBe(true);
	const mailboxes = (await mailboxResponse.json()).mailboxes as Array<{ id: string; localPart: string }>;
	const support = mailboxes.find((mailbox) => mailbox.localPart === "support");
	expect(support, "the demo account has a support mailbox").toBeTruthy();

	const labelResponse = await page.request.post("/api/labels", { data: { name: "Vendor-A", mailboxId: support!.id } });
	const labelBody = await labelResponse.json().catch(() => null);
	expect(labelResponse.ok(), JSON.stringify(labelBody)).toBe(true);
	const label = labelBody.label as { id: string };

	const listResponse = await page.request.get(`/api/messages?mailboxId=${support!.id}&limit=100`);
	expect(listResponse.ok()).toBe(true);
	const messages = (await listResponse.json()).messages as MessageRow[];
	const sent = messages.find((message) => message.direction === "outbound" && message.status === "sent" && message.toAddr.includes("maya@acme.test"));
	const received = messages.find((message) => message.direction === "inbound" && message.status === "received" && message.fromAddr.includes("maya@acme.test"));
	expect(sent, "the seeded message sent to Maya Chen").toBeTruthy();
	expect(received, "the seeded message received from Maya Chen").toBeTruthy();

	for (const message of [sent!, received!]) {
		const applied = await page.request.put(`/api/messages/${message.id}/labels`, { data: { labelIds: [label.id] } });
		expect(applied.ok(), await applied.text()).toBe(true);
	}

	// Three more labels on the received message: with the open label hidden the
	// row has three left, so it must show two chips and a "+1" chip.
	const extraLabelIds: string[] = [];
	for (const name of ["Billing", "Ops", "Urgent"]) {
		const created = await page.request.post("/api/labels", { data: { name, mailboxId: support!.id } });
		const createdBody = await created.json().catch(() => null);
		expect(created.ok(), JSON.stringify(createdBody)).toBe(true);
		extraLabelIds.push((createdBody.label as { id: string }).id);
	}
	const appliedExtra = await page.request.put(`/api/messages/${received!.id}/labels`, { data: { labelIds: [label.id, ...extraLabelIds] } });
	expect(appliedExtra.ok(), await appliedExtra.text()).toBe(true);

	// The label view reads the selected mailbox; choose support before the list mounts.
	await page.evaluate((mailboxId) => localStorage.setItem("selected-mailbox-id", mailboxId), support!.id);
	await page.goto(`/label/${label.id}`);
	await expect(page.locator('[role="listitem"]').first()).toBeVisible();

	// The before job runs this file against fork/main: it only needs the same data and images.
	if (screenshotOnly) {
		await captureScreenshots(page, screenshotPrefix);
		return;
	}

	const sentRow = page.locator('[role="listitem"]').filter({ hasText: "To: Maya Chen" });
	await expect(sentRow).toHaveCount(1);
	await expect(sentRow).toContainText("Re: Cannot access workspace");
	await expect(sentRow.locator("[data-message-icon]").getByRole("img", { name: "Sent" })).toBeVisible();

	const receivedRow = page.locator('[role="listitem"]').filter({ hasText: "Cannot access workspace" }).filter({ hasNotText: "Re:" });
	await expect(receivedRow).toHaveCount(1);
	await expect(receivedRow).toContainText("Maya Chen");
	await expect(receivedRow.locator("[data-message-icon]").getByRole("img", { name: "Received" })).toBeVisible();
	// One fixed icon column: the sent and received rows put their icon at the same x.
	await expectIconColumnAligned(page);

	// Wide one-row layout: chips stay before the subject (Gmail), the open label's
	// own chip is hidden, and the rest fold into a "+N" chip that names them.
	await expect(receivedRow.locator('[data-label-chip="Vendor-A"]')).toHaveCount(0);
	await expect(receivedRow.locator("[data-label-chip]")).toHaveCount(2);
	const wideOverflow = receivedRow.locator("[data-label-chip-overflow]");
	await expect(wideOverflow).toHaveCount(1);
	await expect(wideOverflow).toHaveText("+1");
	await expect(wideOverflow).toHaveAttribute("aria-label", "More labels: Urgent");
	const wideChipOffset = await receivedRow.evaluate((row) => {
		const chip = row.querySelector("[data-label-chip]");
		const subject = row.querySelector("[data-message-subject]");
		if (!chip || !subject) return null;
		const chipBox = chip.getBoundingClientRect();
		const subjectBox = subject.getBoundingClientRect();
		return Math.abs((chipBox.top + chipBox.bottom) / 2 - (subjectBox.top + subjectBox.bottom) / 2);
	});
	expect(wideChipOffset, "the wide chip sits on the subject line").not.toBeNull();
	expect(wideChipOffset!).toBeLessThan(6);

	// Search inside the label view keeps both directions distinguishable.
	await page.locator("[data-mail-search-input]").fill("Cannot access");
	await expect(page.locator('[role="listitem"]').filter({ hasText: "To: Maya Chen" })).toContainText("Re: Cannot access workspace");
	await expect(page.locator("[data-message-icon]").getByRole("img", { name: "Sent" })).toBeVisible();
	await page.getByLabel("Clear search").click();

	// Bulgarian wording: "До: <name>", "Изпратено" and "Получено".
	const origin = new URL(page.url()).origin;
	await page.context().addCookies([{ name: "mailflare-locale", value: "bg", url: origin }]);
	await page.reload();
	await expect(page.locator('[role="listitem"]').filter({ hasText: "До: Maya Chen" })).toHaveCount(1);
	await expect(page.getByRole("img", { name: "Изпратено" })).toBeVisible();
	await expect(page.getByRole("img", { name: "Получено" })).toBeVisible();

	// Sent and Inbox use the same icon column, so their icons must line up with the
	// label view's, even though Inbox shows the star control there instead.
	const labelIconLeft = (await iconSlotLefts(page))[0];
	for (const path of ["/sent", "/inbox"]) {
		await page.goto(path);
		await waitForRenderedList(page);
		await expectIconColumnAligned(page);
		expect((await iconSlotLefts(page))[0], `${path} icon column`).toBe(labelIconLeft);
	}

	// On a phone the icon column is a fixed slot after the checkbox, aligned the same way.
	await page.goto(`/label/${label.id}`);
	await waitForRenderedList(page);
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(page.locator("[data-message-icon]").first()).toBeVisible();
	await expectIconColumnAligned(page);

	// Narrow three-line row: the chips move under the preview, so the subject is
	// whole; the open label's chip is hidden and the rest fold into a "+N" chip
	// whose Bulgarian aria label names the folded label.
	const narrowReceived = page.locator('[role="listitem"]').filter({ hasText: "Cannot access workspace" }).filter({ hasNotText: "Re:" });
	await expect(narrowReceived.locator('[data-label-chip="Vendor-A"]')).toHaveCount(0);
	await expect(narrowReceived.locator("[data-label-chip]")).toHaveCount(2);
	const narrowOverflow = narrowReceived.locator("[data-label-chip-overflow]");
	await expect(narrowOverflow).toHaveCount(1);
	await expect(narrowOverflow).toHaveText("+1");
	await expect(narrowOverflow).toHaveAttribute("aria-label", "Още етикети: Urgent");
	const narrowChipPosition = await narrowReceived.evaluate((row) => {
		const chip = row.querySelector("[data-label-chip]");
		const preview = row.querySelector("[data-message-preview]");
		const subject = row.querySelector("[data-message-subject]");
		if (!chip || !preview || !subject) return null;
		return {
			insideSubject: subject.contains(chip),
			chipTop: chip.getBoundingClientRect().top,
			previewBottom: preview.getBoundingClientRect().bottom,
		};
	});
	expect(narrowChipPosition, "the narrow row has a subject, a preview and a chip").not.toBeNull();
	expect(narrowChipPosition!.insideSubject, "the chip is not on the subject line").toBe(false);
	expect(narrowChipPosition!.chipTop, "the chip sits under the preview").toBeGreaterThanOrEqual(narrowChipPosition!.previewBottom - 1);

	await page.setViewportSize({ width: 1280, height: 720 });

	await captureScreenshots(page, screenshotPrefix);
});
