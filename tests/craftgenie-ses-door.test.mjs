// CraftGenie fork: the Amazon SES-style send API ("SES door"). Real AWS SDK clients (@aws-sdk/client-sesv2,
// @aws-sdk/client-ses, and boto3 when SES_DOOR_PYTHON names a Python with boto3) talk to the door served by
// the same Node adapter the server uses, against SQLite with every migration applied and the real
// sendEmail; the provider binding is a recorder.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { GetAccountCommand, SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { GetSendQuotaCommand, SendEmailCommand as SendEmailV1Command, SendRawEmailCommand, SESClient } from "@aws-sdk/client-ses";
import { SignatureV4 } from "@smithy/signature-v4";
import { Sha256 } from "@aws-crypto/sha256-js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-ses-door-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

// New contacts look up a Gravatar; keep the tests off the network but let them reach the local door.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => (String(input?.url ?? input).startsWith("http://127.0.0.1:") ? realFetch(input, init) : new Response("not found", { status: 404 }));

const common = {
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	external: ["better-sqlite3", "drizzle-orm", "drizzle-orm/*", "postal-mime", "mimetext", "zod", "@smithy/*", "@aws-crypto/*"],
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
};
await build({
	...common,
	stdin: {
		contents: `
			export { serveSesDoor } from "./src/lib/ses-door/node";
			export { handleSesFetch } from "./src/lib/ses-door/http";
			export { createSesKey, listSesKeys, deleteSesKey } from "./src/lib/ses-door/keys";
			export { sesDoorBasePath, sesDoorSettings } from "./src/lib/ses-door/settings";
			export { getDb } from "./src/db";
			export { sesErrorForSend } from "./src/lib/ses-door/handler";
			export { SEND_DAILY_LIMIT_ERROR, SEND_COMPANY_LIMIT_ERROR } from "./src/lib/send-limits/service";
		`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(outDir, "door.mjs"),
});
await build({
	...common,
	entryPoints: { database: join(root, "server/runtime/sqlite-database.ts"), migrate: join(root, "server/runtime/migrate.ts") },
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
});
const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const door = await load("door");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const seconds = (date) => Math.floor(date.getTime() / 1000);
const owner = { id: "owner", role: "user" };
const REGION = "eu-central-1";

/**
 * `owner` owns the mailbox `mbx` (owner@example.com, alias news@example.com) and `support`
 * (support@example.com). example.com sends through the Cloudflare binding, recorded in `sent`.
 * The door is served on a local port exactly as server/index.ts serves it.
 */
async function createFixture(t, { maxDay = "100", maxRate = "100", now } = {}) {
	const saved = { ...process.env };
	process.env.CG_SES_ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";
	process.env.CG_SES_MAX_24H_SEND = maxDay;
	process.env.CG_SES_MAX_SEND_RATE = maxRate;
	delete process.env.CG_SES_HOSTNAMES;
	t.after(() => { process.env = saved; });
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const at = seconds(new Date());
	const run = (sql, ...params) => database.db.prepare(sql).run(...params);
	const all = (sql, ...params) => database.db.prepare(sql).all(...params);
	run("INSERT INTO users (id, email, name, password_hash, spam_protection_enabled, created_at) VALUES ('owner', 'owner@example.com', 'Olivia', 'x', 0, ?)", at);
	run("INSERT INTO users (id, email, name, password_hash, spam_protection_enabled, created_at) VALUES ('other', 'other@example.com', 'Oscar', 'x', 0, ?)", at);
	run("INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, created_at) VALUES ('d1', 'owner', 'example.com', 'zone', 'active', 'cloudflare', 1, ?)", at);
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mbx', 'owner', 'd1', 'owner', ?)", at);
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('support', 'owner', 'd1', 'support', ?)", at);
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('others', 'other', 'd1', 'other', ?)", at);
	run("INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, created_at) VALUES ('al1', 'mbx', 'd1', 'news', ?)", at);
	const sent = [];
	const objects = new Map();
	const env = {
		DB: database,
		APP_URL: "https://mail.example.com",
		EMAIL: {
			async send(message) {
				sent.push(message);
				return { messageId: `<sent-${sent.length}@example.com>` };
			},
		},
		OUTBOUND_QUEUE: { async send() {} },
		BUCKET: {
			async put(key, value) { objects.set(key, value); return { key }; },
			async get(key) { const value = objects.get(key); return value === undefined ? null : { arrayBuffer: async () => value, text: async () => (typeof value === "string" ? value : new TextDecoder().decode(value)), size: value.byteLength }; },
			async head(key) { const value = objects.get(key); return value === undefined ? null : { key, size: value.byteLength ?? 0 }; },
			async delete(key) { objects.delete(key); },
		},
	};
	const server = createServer((req, res) => {
		void door.serveSesDoor(env, req, res, now ? { now } : undefined).then((handled) => {
			if (!handled) { res.statusCode = 404; res.end("app"); }
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const origin = `http://127.0.0.1:${server.address().port}`;
	const endpoint = `${origin}/ses`;
	const key = async (input = {}) => door.createSesKey(env, owner, { name: "Shop", mailboxId: "mbx", ...input });
	const credentialsOf = (issued, secret = issued.secretAccessKey) => ({ accessKeyId: issued.key.accessKeyId, secretAccessKey: secret });
	const v2 = (issued, secret) => new SESv2Client({ endpoint, region: REGION, credentials: credentialsOf(issued, secret), maxAttempts: 1 });
	const v1 = (issued, secret) => new SESClient({ endpoint, region: REGION, credentials: credentialsOf(issued, secret), maxAttempts: 1 });
	const message = (id) => all("SELECT id, status, mailbox_id, from_addr, to_addr, cc_addr, bcc_addr, subject, text_body, html_body, direction FROM messages WHERE id = ?", id)[0];
	const attachmentsOf = (id) => all("SELECT filename, content_type AS type, size FROM message_attachments WHERE message_id = ? ORDER BY filename", id);
	const audits = (id) => all("SELECT action, metadata FROM audit_logs WHERE message_id = ? ORDER BY created_at, rowid", id).map((row) => ({ action: row.action, metadata: JSON.parse(row.metadata ?? "null") }));
	return { env, run, all, sent, origin, endpoint, key, v2, v1, message, attachmentsOf, audits };
}

const simple = (extra = {}) => ({
	FromEmailAddress: "owner@example.com",
	Destination: { ToAddresses: ["maya@partner.test"], CcAddresses: ["ops@partner.test"] },
	ReplyToAddresses: ["help@example.com"],
	Content: { Simple: { Subject: { Data: "Order 1001" }, Body: { Text: { Data: "Thanks for your order." }, Html: { Data: "<p>Thanks for your order.</p>" } } } },
	...extra,
});

const PDF = Buffer.from("%PDF-1.4\n% a tiny invoice\n");
/** A multipart/mixed message with a text part and a PDF, the way SendRawEmail callers build one. */
function rawMime({ from = "owner@example.com", to = "maya@partner.test", subject = "Invoice 77", extraHeaders = "" } = {}) {
	return Buffer.from([
		`From: Shop <${from}>`,
		`To: ${to}`,
		`Subject: ${subject}`,
		"MIME-Version: 1.0",
		"X-Shop-Order: 77",
		extraHeaders,
		'Content-Type: multipart/mixed; boundary="b1"',
		"",
		"--b1",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Your invoice is attached.",
		"--b1",
		'Content-Type: application/pdf; name="invoice-77.pdf"',
		'Content-Disposition: attachment; filename="invoice-77.pdf"',
		"Content-Transfer-Encoding: base64",
		"",
		PDF.toString("base64"),
		"--b1--",
		"",
	].filter((line, index) => line !== "" || index > 5).join("\r\n"));
}

/** Signs a request with Amazon's signer, so a test can change one thing about it afterwards. */
async function signedRequest(origin, { accessKeyId, secretAccessKey }, { path = "/ses/v2/email/outbound-emails", body = JSON.stringify(simple()), contentType = "application/json", signingDate = new Date() } = {}) {
	const url = new URL(path, origin);
	const signer = new SignatureV4({ credentials: { accessKeyId, secretAccessKey }, region: REGION, service: "ses", sha256: Sha256 });
	const signed = await signer.sign({ method: "POST", protocol: "http:", hostname: url.hostname, port: Number(url.port), path: url.pathname, headers: { host: url.host, "content-type": contentType }, body }, { signingDate });
	return { url: url.href, headers: signed.headers, body };
}
const post = (request, headers = request.headers) => fetch(request.url, { method: "POST", headers: Object.fromEntries(Object.entries(headers).filter(([name]) => name !== "host")), body: request.body });

// ---------------------------------------------------------------------------------------------
// Sending through the real SDKs

test("SESv2 SendEmail (Simple) goes through the normal send path and lands in Sent", async (t) => {
	const f = await createFixture(t);
	const issued = await f.key();
	const answer = await f.v2(issued).send(new SendEmailCommand(simple()));
	assert.match(answer.MessageId, /^msg_/);
	assert.equal(f.sent.length, 1);
	assert.deepEqual(f.sent[0].to, ["maya@partner.test"]);
	assert.deepEqual(f.sent[0].cc, ["ops@partner.test"]);
	assert.equal(f.sent[0].subject, "Order 1001");
	assert.equal(f.sent[0].text, "Thanks for your order.");
	assert.equal(f.sent[0].headers["Reply-To"], "help@example.com");
	assert.match(f.sent[0].from, /owner@example\.com/);
	const stored = f.message(answer.MessageId);
	assert.equal(stored.status, "sent", "the Sent folder is status = sent");
	assert.equal(stored.direction, "outbound");
	assert.equal(stored.mailbox_id, "mbx");
	assert.equal(stored.html_body, "<p>Thanks for your order.</p>");
	assert.deepEqual(f.audits(answer.MessageId).map((entry) => entry.action), ["email.send", "email.send.ses"]);
	assert.deepEqual(f.audits(answer.MessageId)[1].metadata, { key: "Shop", accessKeyId: issued.key.accessKeyId, api: "v2", action: "SendEmail" });
});

test("SESv2 sends Simple with an attachment, and Raw MIME with an attachment", async (t) => {
	const f = await createFixture(t);
	const client = f.v2(await f.key());
	const withFile = await client.send(new SendEmailCommand(simple({
		Content: { Simple: { Subject: { Data: "Report" }, Body: { Text: { Data: "Attached." } }, Attachments: [{ FileName: "report.pdf", ContentType: "application/pdf", RawContent: PDF }] } },
	})));
	assert.equal(new TextDecoder().decode(f.sent[0].attachments[0].content), PDF.toString());
	assert.deepEqual(f.attachmentsOf(withFile.MessageId), [{ filename: "report.pdf", type: "application/pdf", size: PDF.byteLength }]);

	const raw = await client.send(new SendEmailCommand({ Content: { Raw: { Data: rawMime() } } }));
	assert.equal(f.sent[1].subject, "Invoice 77");
	assert.deepEqual(f.sent[1].to, ["maya@partner.test"]);
	assert.equal(f.sent[1].text.trim(), "Your invoice is attached.");
	assert.equal(f.sent[1].headers["X-Shop-Order"], "77", "custom X- headers are kept");
	assert.equal(f.sent[1].attachments[0].filename, "invoice-77.pdf");
	assert.equal(Buffer.from(f.sent[1].attachments[0].content).toString(), PDF.toString());
	assert.equal(f.message(raw.MessageId).status, "sent");
	assert.equal(f.attachmentsOf(raw.MessageId).length, 1);
});

test("SES (v1 Query API) SendEmail and SendRawEmail answer in XML with a MessageId", async (t) => {
	const f = await createFixture(t);
	const client = f.v1(await f.key());
	const plain = await client.send(new SendEmailV1Command({
		Source: "owner@example.com",
		Destination: { ToAddresses: ["maya@partner.test"], BccAddresses: ["audit@partner.test"] },
		Message: { Subject: { Data: "Welcome" }, Body: { Html: { Data: "<b>Hello</b>" } } },
	}));
	assert.match(plain.MessageId, /^msg_/);
	assert.deepEqual(f.sent[0].bcc, ["audit@partner.test"]);
	assert.equal(f.sent[0].html, "<b>Hello</b>");
	assert.equal(f.message(plain.MessageId).status, "sent");

	// Destinations is the envelope: the Cc in the header is not sent to, the extra address is a blind copy.
	const raw = await client.send(new SendRawEmailCommand({
		RawMessage: { Data: rawMime({ extraHeaders: "Cc: shown@partner.test" }) },
		Destinations: ["maya@partner.test", "hidden@partner.test"],
	}));
	assert.deepEqual(f.sent[1].to, ["maya@partner.test"]);
	assert.deepEqual(f.sent[1].cc ?? [], []);
	assert.deepEqual(f.sent[1].bcc, ["hidden@partner.test"]);
	assert.equal(f.sent[1].attachments[0].filename, "invoice-77.pdf");
	assert.equal(f.message(raw.MessageId).status, "sent");
	assert.deepEqual(f.audits(raw.MessageId).at(-1).metadata.action, "SendRawEmail");
});

test("an alias of the mailbox may be the From; the sent copy files under the key's mailbox", async (t) => {
	const f = await createFixture(t);
	const answer = await f.v2(await f.key()).send(new SendEmailCommand(simple({ FromEmailAddress: "Shop News <news@example.com>" })));
	assert.match(f.message(answer.MessageId).from_addr, /news@example\.com/);
	assert.equal(f.message(answer.MessageId).mailbox_id, "mbx");
});

// ---------------------------------------------------------------------------------------------
// Refusals

test("a wrong secret, a changed signature, an unknown key and an old timestamp are refused", async (t) => {
	const f = await createFixture(t);
	const issued = await f.key();
	await assert.rejects(f.v2(issued, "wrong".padEnd(40, "x")).send(new SendEmailCommand(simple())), (error) => error.name === "SignatureDoesNotMatch" && error.$metadata.httpStatusCode === 403);
	await assert.rejects(f.v1(issued, "wrong".padEnd(40, "x")).send(new GetSendQuotaCommand({})), (error) => error.name === "SignatureDoesNotMatch");
	await assert.rejects(f.v2({ key: { accessKeyId: "CGSKAAAAAAAAAAAAAAAA" }, secretAccessKey: issued.secretAccessKey }).send(new SendEmailCommand(simple())), (error) => error.name === "UnrecognizedClientException" && error.$metadata.httpStatusCode === 403);
	await assert.rejects(f.v1({ key: { accessKeyId: "CGSKAAAAAAAAAAAAAAAA" }, secretAccessKey: issued.secretAccessKey }).send(new GetSendQuotaCommand({})), (error) => error.name === "InvalidClientTokenId");

	const credentials = { accessKeyId: issued.key.accessKeyId, secretAccessKey: issued.secretAccessKey };
	const good = await signedRequest(f.origin, credentials);
	const flipped = good.headers.authorization.replace(/Signature=([0-9a-f])/, (_, c) => `Signature=${c === "0" ? "1" : "0"}`);
	const changed = await post(good, { ...good.headers, authorization: flipped });
	assert.equal(changed.status, 403);
	assert.equal(changed.headers.get("x-amzn-errortype"), "SignatureDoesNotMatch");

	const tampered = await post({ ...good, body: JSON.stringify(simple({ FromEmailAddress: "support@example.com" })) });
	assert.equal(tampered.status, 403, "a body changed after signing does not pass");

	const old = await post(await signedRequest(f.origin, credentials, { signingDate: new Date(Date.now() - 20 * 60 * 1000) }));
	assert.equal(old.status, 403);
	assert.equal(old.headers.get("x-amzn-errortype"), "InvalidSignatureException");
	assert.match((await old.json()).message, /expired/i);
	const oldV1 = await post(await signedRequest(f.origin, credentials, { path: "/ses/", contentType: "application/x-www-form-urlencoded", body: "Action=GetSendQuota&Version=2010-12-01", signingDate: new Date(Date.now() + 20 * 60 * 1000) }));
	assert.equal(oldV1.status, 400);
	assert.match(await oldV1.text(), /<Code>RequestExpired<\/Code>/);

	const unsigned = await fetch(`${f.endpoint}/v2/email/outbound-emails`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(simple()) });
	assert.equal(unsigned.status, 403);
	assert.equal(f.sent.length, 0, "nothing was sent");
});

test("a From address the key may not send as is refused with MailFromDomainNotVerified", async (t) => {
	const f = await createFixture(t);
	const narrow = await f.key({ allowedFrom: ["news@example.com"] });
	await assert.rejects(f.v2(narrow).send(new SendEmailCommand(simple())), (error) => error.name === "MailFromDomainNotVerifiedException" && error.$metadata.httpStatusCode === 400);
	await assert.rejects(f.v1(narrow).send(new SendEmailV1Command({ Source: "owner@example.com", Destination: { ToAddresses: ["maya@partner.test"] }, Message: { Subject: { Data: "x" }, Body: { Text: { Data: "x" } } } })), (error) => error.name === "MailFromDomainNotVerifiedException" && error.$metadata.httpStatusCode === 400);
	const wide = await f.key();
	await assert.rejects(f.v2(wide).send(new SendEmailCommand(simple({ FromEmailAddress: "support@example.com" }))), (error) => error.name === "MailFromDomainNotVerifiedException", "another mailbox of the same user");
	await assert.rejects(f.v2(wide).send(new SendEmailCommand(simple({ FromEmailAddress: "other@example.com" }))), (error) => error.name === "MailFromDomainNotVerifiedException", "another user's mailbox");
	await assert.rejects(f.v2(wide).send(new SendEmailCommand({ FromEmailAddress: "owner@example.com", Content: { Raw: { Data: rawMime({ from: "support@example.com" }) } } })), (error) => error.name === "MailFromDomainNotVerifiedException", "the raw From header is checked too");
	assert.equal(f.sent.length, 0);
	await assert.rejects(() => door.createSesKey(f.env, owner, { name: "x", mailboxId: "mbx", allowedFrom: ["support@example.com"] }), /not an address of this mailbox/);
	await assert.rejects(() => door.createSesKey(f.env, owner, { name: "x", mailboxId: "others" }), /Mailbox not found/);
});

test("the daily quota and the send rate answer like SES, and the quota reads report them", async (t) => {
	const fixed = new Date();
	const f = await createFixture(t, { maxDay: "3", maxRate: "2", now: () => fixed });
	const issued = await f.key();
	const client = f.v2(issued);
	await client.send(new SendEmailCommand(simple()));
	await client.send(new SendEmailCommand(simple({ Content: { Simple: { Subject: { Data: "Second" }, Body: { Text: { Data: "2" } } } } })));
	await assert.rejects(client.send(new SendEmailCommand(simple({ Content: { Simple: { Subject: { Data: "Third" }, Body: { Text: { Data: "3" } } } } }))), (error) => error.name === "TooManyRequestsException" && error.$metadata.httpStatusCode === 429);
	await assert.rejects(f.v1(issued).send(new SendEmailV1Command({ Source: "owner@example.com", Destination: { ToAddresses: ["maya@partner.test"] }, Message: { Subject: { Data: "v1" }, Body: { Text: { Data: "x" } } } })), (error) => error.name === "Throttling" && /sending rate/.test(error.message));

	const account = await client.send(new GetAccountCommand({}));
	assert.deepEqual(account.SendQuota, { Max24HourSend: 3, MaxSendRate: 2, SentLast24Hours: 2 });
	assert.equal(account.SendingEnabled, true);
	const quota = await f.v1(issued).send(new GetSendQuotaCommand({}));
	assert.deepEqual({ max: quota.Max24HourSend, rate: quota.MaxSendRate, sent: quota.SentLast24Hours }, { max: 3, rate: 2, sent: 2 });

	// A second later the rate allows one more, and then the day is full.
	fixed.setTime(fixed.getTime() + 1000);
	await client.send(new SendEmailCommand(simple({ Content: { Simple: { Subject: { Data: "Fourth" }, Body: { Text: { Data: "4" } } } } })));
	fixed.setTime(fixed.getTime() + 1000);
	await assert.rejects(client.send(new SendEmailCommand(simple({ Content: { Simple: { Subject: { Data: "Fifth" }, Body: { Text: { Data: "5" } } } } }))), (error) => error.name === "LimitExceededException" && /Daily message quota/.test(error.message));
	await assert.rejects(f.v1(issued).send(new SendEmailV1Command({ Source: "owner@example.com", Destination: { ToAddresses: ["maya@partner.test"] }, Message: { Subject: { Data: "v1" }, Body: { Text: { Data: "x" } } } })), (error) => error.name === "Throttling" && /Daily message quota/.test(error.message));
	assert.equal(f.sent.length, 3);
});

test("the daily send limits answer as an SES daily quota refusal, below 500 so the reservation is released", () => {
	for (const message of [door.SEND_DAILY_LIMIT_ERROR, door.SEND_COMPANY_LIMIT_ERROR]) {
		const error = door.sesErrorForSend(new Error(message), "owner@example.com");
		assert.equal(error.code, "LimitExceededException");
		assert.equal(error.statusFor("v2"), 400);
		assert.equal(error.statusFor("v1"), 400);
		assert.ok(error.status < 500);
	}
});

test("a replayed signed request returns the first answer and sends nothing again", async (t) => {
	const f = await createFixture(t);
	const issued = await f.key();
	const request = await signedRequest(f.origin, { accessKeyId: issued.key.accessKeyId, secretAccessKey: issued.secretAccessKey });
	const first = await post(request);
	assert.equal(first.status, 200);
	const again = await post(request);
	assert.equal(again.status, 200);
	assert.deepEqual(await again.json(), await first.json());
	assert.equal(f.sent.length, 1);
});

test("Template content and unknown operations get a clear error", async (t) => {
	const f = await createFixture(t);
	const issued = await f.key();
	await assert.rejects(f.v2(issued).send(new SendEmailCommand({ FromEmailAddress: "owner@example.com", Destination: { ToAddresses: ["maya@partner.test"] }, Content: { Template: { TemplateName: "welcome", TemplateData: "{}" } } })), (error) => error.name === "BadRequestException" && /Template content is not supported/.test(error.message));
	const unknown = await post(await signedRequest(f.origin, { accessKeyId: issued.key.accessKeyId, secretAccessKey: issued.secretAccessKey }, { path: "/ses/", contentType: "application/x-www-form-urlencoded", body: "Action=VerifyEmailIdentity&EmailAddress=a%40b.test" }));
	assert.equal(unknown.status, 400);
	assert.match(await unknown.text(), /<Code>InvalidAction<\/Code>/);
	assert.equal(f.sent.length, 0);
});

// ---------------------------------------------------------------------------------------------
// Keys and routing

test("keys: the secret is stored encrypted, listed without it, and a deleted key stops working", async (t) => {
	const f = await createFixture(t);
	const issued = await f.key({ name: "WordPress" });
	assert.match(issued.key.accessKeyId, /^CGSK[A-Z2-7]{16}$/);
	assert.match(issued.secretAccessKey, /^[A-Za-z0-9]{40}$/);
	const [row] = f.all("SELECT secret_ciphertext, allowed_from FROM ses_keys WHERE id = ?", issued.key.id);
	assert.ok(!row.secret_ciphertext.includes(issued.secretAccessKey), "never stored in the clear");
	assert.match(row.secret_ciphertext, /^v1:/);
	const listed = await door.listSesKeys(f.env, "owner");
	assert.deepEqual(listed.map((key) => key.name), ["WordPress"]);
	assert.equal(JSON.stringify(listed).includes(issued.secretAccessKey), false);
	await f.v2(issued).send(new SendEmailCommand(simple()));
	assert.ok((await door.listSesKeys(f.env, "owner"))[0].lastUsedAt, "last use is recorded");

	// Another encryption key cannot open it: the key is refused, not misread.
	process.env.CG_SES_ENCRYPTION_KEY = "a-different-key-0123456789abcdefgh";
	await assert.rejects(f.v2(issued).send(new SendEmailCommand(simple())), (error) => error.name === "UnrecognizedClientException");
	process.env.CG_SES_ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";

	assert.equal(await door.deleteSesKey(f.env, "other", issued.key.id), false, "only the owner deletes it");
	assert.equal(await door.deleteSesKey(f.env, "owner", issued.key.id), true);
	await assert.rejects(f.v2(issued).send(new SendEmailCommand(simple())), (error) => error.name === "UnrecognizedClientException");
	assert.equal(f.sent.length, 1);
});

test("routing: the /ses prefix on any host, or a whole host from CG_SES_HOSTNAMES", () => {
	assert.equal(door.sesDoorBasePath("/ses", "mail.example.com", []), "/ses");
	assert.equal(door.sesDoorBasePath("/ses/v2/email/outbound-emails", "mail.example.com", []), "/ses");
	assert.equal(door.sesDoorBasePath("/sessions", "mail.example.com", []), null);
	assert.equal(door.sesDoorBasePath("/api/v1/send", "mail.example.com", []), null);
	assert.equal(door.sesDoorBasePath("/v2/email/outbound-emails", "SES-Mail.example.com:443", ["ses-mail.example.com"]), "");
	assert.equal(door.sesDoorBasePath("/", "ses-mail.example.com", ["ses-mail.example.com"]), "");
	assert.deepEqual(door.sesDoorSettings({ CG_SES_HOSTNAMES: " A.example.com, b.example.com ,", CG_SES_MAX_24H_SEND: "0", CG_SES_MAX_SEND_RATE: "abc" }).hostnames, ["a.example.com", "b.example.com"]);
	assert.deepEqual(door.sesDoorSettings({}).limits, { max24HourSend: 2000, maxSendRate: 5 });
});

test("a dedicated SES host serves the door at the root path", async (t) => {
	const f = await createFixture(t);
	const issued = await f.key();
	process.env.CG_SES_HOSTNAMES = "127.0.0.1";
	const client = new SESv2Client({ endpoint: f.origin, region: REGION, credentials: { accessKeyId: issued.key.accessKeyId, secretAccessKey: issued.secretAccessKey }, maxAttempts: 1 });
	const answer = await client.send(new SendEmailCommand(simple()));
	assert.equal(f.message(answer.MessageId).status, "sent");
});

// ---------------------------------------------------------------------------------------------
// boto3 (Python), when CI provides it

test("boto3 sends Simple and Raw mail with an attachment over SESv2 and SES", { skip: !process.env.SES_DOOR_PYTHON && "set SES_DOOR_PYTHON to a Python with boto3" }, async (t) => {
	const f = await createFixture(t);
	const issued = await f.key();
	const { stdout } = await promisify(execFile)(process.env.SES_DOOR_PYTHON, ["-I", join(root, "tests/fixtures/ses-door-boto3.py")], {
		env: { SES_ENDPOINT: f.endpoint, SES_REGION: REGION, SES_KEY: issued.key.accessKeyId, SES_SECRET: issued.secretAccessKey, PATH: process.env.PATH ?? "" },
	});
	const ids = JSON.parse(stdout);
	assert.equal(ids.length, 3);
	for (const id of ids) assert.equal(f.message(id).status, "sent");
	assert.equal(f.sent.length, 3);
	assert.equal(f.sent[1].attachments[0].filename, "invoice.pdf");
	assert.equal(f.sent[2].attachments[0].filename, "invoice.pdf");
});

// ---------------------------------------------------------------------------------------------
// Review findings (PR #42)

test("revoking a used key does not give its sends back to the 24-hour quota", async (t) => {
	const f = await createFixture(t, { maxDay: "1" });
	const first = await f.key();
	await f.v2(first).send(new SendEmailCommand(simple()));
	await door.deleteSesKey(f.env, "owner", first.key.id);
	const second = await f.key({ name: "Again" });
	await assert.rejects(f.v2(second).send(new SendEmailCommand(simple({ Content: { Simple: { Subject: { Data: "After revoke" }, Body: { Text: { Data: "x" } } } } }))), (error) => error.name === "LimitExceededException");
	assert.equal((await f.v2(second).send(new GetAccountCommand({}))).SendQuota.SentLast24Hours, 1);
	assert.equal(f.sent.length, 1);
});

test("without CG_SES_ENCRYPTION_KEY no SES key is issued, so none can be sealed with a value that is lost", async (t) => {
	const f = await createFixture(t);
	delete process.env.CG_SES_ENCRYPTION_KEY;
	await assert.rejects(() => f.key(), /CG_SES_ENCRYPTION_KEY/);
	assert.equal(f.all("SELECT count(*) AS n FROM ses_keys")[0].n, 0);
});

test("a send that went out is never sent again on replay, even if recording it fails", async (t) => {
	const f = await createFixture(t);
	const issued = await f.key();
	f.run("CREATE TRIGGER fail_ses_completion BEFORE UPDATE ON ses_key_sends BEGIN SELECT RAISE(ABORT, 'disk full'); END");
	const request = await signedRequest(f.origin, { accessKeyId: issued.key.accessKeyId, secretAccessKey: issued.secretAccessKey });
	const first = await post(request);
	assert.equal(first.status, 200, "the message went out, so the client hears it did");
	assert.equal(f.sent.length, 1);
	const again = await post(request);
	assert.notEqual(again.status, 200);
	assert.equal(f.sent.length, 1, "the replay does not send a second copy");
});

test("a request whose Host makes no URL is left to the app instead of crashing the server", async (t) => {
	const f = await createFixture(t);
	const port = new URL(f.origin).port;
	const answer = await new Promise((resolve, reject) => {
		const socket = connect(Number(port), "127.0.0.1", () => socket.write("GET /ses HTTP/1.1\r\nHost: %\r\nConnection: close\r\n\r\n"));
		let data = "";
		socket.on("data", (chunk) => { data += chunk; });
		socket.on("end", () => resolve(data));
		socket.on("error", reject);
	});
	assert.match(answer, /^HTTP\/1\.1 404/, "the door declined it; the app answered");
	const issued = await f.key();
	await f.v2(issued).send(new SendEmailCommand(simple()));
	assert.equal(f.sent.length, 1, "the server still serves");
});

test("a send that fails after the provider took it keeps its reservation, so a replay cannot send it again", async (t) => {
	const f = await createFixture(t);
	const issued = await f.key();
	f.run("CREATE TRIGGER fail_send_audit BEFORE INSERT ON audit_logs WHEN NEW.action = 'email.send' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
	const request = await signedRequest(f.origin, { accessKeyId: issued.key.accessKeyId, secretAccessKey: issued.secretAccessKey });
	const first = await post(request);
	assert.equal(first.status, 500);
	assert.equal(f.sent.length, 1, "the provider had it");
	const again = await post(request);
	assert.notEqual(again.status, 200);
	assert.equal(f.sent.length, 1, "the replay does not send a second copy");
	// A refusal before anything went out frees the signature: the same request may be tried again.
	f.run("DROP TRIGGER fail_send_audit");
	const refused = await signedRequest(f.origin, { accessKeyId: issued.key.accessKeyId, secretAccessKey: issued.secretAccessKey }, { body: JSON.stringify(simple({ Destination: { ToAddresses: Array.from({ length: 51 }, (_, i) => `r${i}@partner.test`) } })) });
	assert.equal((await post(refused)).status, 400);
	assert.equal((await post(refused)).status, 400, "answered again, not refused as a replay");
});

test("the Worker adapter stops reading a body without Content-Length once it passes the limit", async (t) => {
	const f = await createFixture(t);
	const chunk = new Uint8Array(1024 * 1024);
	let pulled = 0;
	const body = new ReadableStream({
		pull(controller) {
			pulled += chunk.byteLength;
			if (pulled > 200 * 1024 * 1024) controller.close();
			else controller.enqueue(chunk);
		},
	});
	const request = new Request("https://mail.example.com/ses/v2/email/outbound-emails", { method: "POST", headers: { "content-type": "application/json" }, body, duplex: "half" });
	const response = await door.handleSesFetch(f.env, request, "/ses");
	assert.equal(response.status, 400);
	assert.equal(response.headers.get("x-amzn-errortype"), "MessageRejected");
	assert.ok(pulled <= 45 * 1024 * 1024, `read ${pulled} bytes before refusing`);
});
