// CraftGenie fork (#28): Drive tools, shared by the assistant and MCP. The tools run against SQLite
// with every migration applied; the MCP server runs with a recording McpServer so its scope and
// mailbox checks execute as shipped. Saving respects the storage quota (#5).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-apps-drive-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
globalThis.fetch = async () => new Response("not found", { status: 404 });

const common = {
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	external: ["better-sqlite3", "drizzle-orm", "drizzle-orm/*", "postal-mime", "mimetext", "zod"],
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
};
await build({
	...common,
	stdin: {
		contents: `
			export * from "./src/lib/assistant-apps/registry";
			export * from "./src/lib/assistant-apps/agent";
			export * from "./src/lib/mcp/app-scopes";
			export { welcomePromptsFor } from "./src/components/agent/welcome-prompts-utils";
			export { getStorageUsage } from "./src/lib/quota/service";
			export * from "./src/lib/assistant-apps/client-events";
		`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(outDir, "apps.mjs"),
});
await build({
	...common,
	entryPoints: { database: join(root, "server/runtime/sqlite-database.ts"), migrate: join(root, "server/runtime/migrate.ts") },
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
});
const mcpMocks = {
	"@modelcontextprotocol/server": `
		export class McpServer {
			constructor() { this.tools = new Map(); }
			registerTool(name, config, handler) { this.tools.set(name, { config, handler }); }
		}
		export const createMcpHandler = (factory) => factory();
	`,
	"@/lib/agent/tools": `export const EMAIL_TOOL_NAMES = []; export const emailToolDescriptions = { edit_draft: "" }; export const emailToolSchemas = { edit_draft: { shape: {} } }; export const runEmailTool = () => { throw new Error("not under test"); };`,
	"@/lib/agent/edit-draft": `export const editAgentDraft = () => { throw new Error("not under test"); };`,
	"@/lib/agent/approvals/utils": `export const requestAgentSend = () => { throw new Error("not under test"); }; export const getAgentSendRequest = () => { throw new Error("not under test"); };`,
	"@/lib/email/scheduled": `export const cancelScheduledSend = () => { throw new Error("not under test"); }; export const getScheduledTime = () => { throw new Error("not under test"); };`,
	"./admin-tools": `export const registerAdminMcpTools = () => {};`,
};
await build({
	...common,
	stdin: { contents: `export { createMailflareMcpHandler } from "./src/lib/mcp/server";`, resolveDir: root, loader: "ts" },
	outfile: join(outDir, "mcp.mjs"),
	plugins: [{
		name: "mcp-mocks",
		setup(builder) {
			builder.onResolve({ filter: /.*/ }, (args) => (args.path in mcpMocks ? { path: args.path, namespace: "mock" } : undefined));
			builder.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: mcpMocks[args.path], loader: "js" }));
		},
	}],
});

const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const lib = await load("apps");
const mcp = await load("mcp");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const seconds = (date) => Math.floor(date.getTime() / 1000);
const owner = { id: "owner", role: "user", email: "owner@example.com", name: "Olivia", calendarEnabled: true, driveEnabled: true, timeZone: "UTC" };
const reader = { id: "reader", role: "user", email: "reader@example.com", name: "Ravi", calendarEnabled: true, driveEnabled: true, timeZone: "UTC" };

/**
 * `owner` owns mailbox `mbx`, with email `m1` carrying two attachments (contract.pdf, 400 bytes;
 * photo.jpg, 500 bytes) and an inline image, and `reader` has a mailbox of their own with `m2`.
 * Owner's Drive: folder Taxes (shared with reader) holding report.xlsx, a trashed folder Old
 * holding hidden.txt, and notes.txt at the top with a public link.
 */
async function createFixture(t) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const now = seconds(new Date());
	const run = (sql, ...params) => database.db.prepare(sql).run(...params);
	const all = (sql, ...params) => database.db.prepare(sql).all(...params);
	for (const [id, name] of [["owner", "Olivia"], ["reader", "Ravi"]]) {
		run("INSERT INTO users (id, email, name, password_hash, spam_protection_enabled, created_at) VALUES (?, ?, ?, 'x', 0, ?)", id, `${id}@example.com`, name, now);
	}
	run("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.com', 'zone', 'active', ?)", now);
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mbx', 'owner', 'd1', 'owner', ?)", now);
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('rmbx', 'reader', 'd1', 'reader', ?)", now);
	run("INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, scopes, created_at) VALUES ('key1', 'mcp', 'owner', 'Claude Desktop', 'ep_x', 'h', '[]', ?)", now);
	const objects = new Map();
	const message = (id, mailboxId, userId) => run("INSERT INTO messages (id, mailbox_id, user_id, direction, from_addr, to_addr, subject, text_body, status, created_at) VALUES (?, ?, ?, 'inbound', 'ana@guest.test', 'owner@example.com', 'Signed contract', 'body', 'received', ?)", id, mailboxId, userId, now);
	const attachment = (id, messageId, filename, size, disposition = "attachment") => {
		run("INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES (?, ?, ?, 'application/octet-stream', ?, ?, ?, ?)", id, messageId, filename, size, disposition, `att/${id}`, now);
		objects.set(`att/${id}`, new Uint8Array(size).buffer);
	};
	message("m1", "mbx", "owner");
	attachment("a1", "m1", "contract.pdf", 400);
	attachment("a2", "m1", "photo.jpg", 500);
	attachment("a3", "m1", "logo.png", 50, "inline");
	message("m2", "rmbx", "reader");
	attachment("a4", "m2", "reader.pdf", 10);
	const item = (id, { parentId = null, kind = "file", name, size = 0, trashed = false, linkToken = null, updated = now } = {}) => run(
		"INSERT INTO drive_items (id, owner_id, parent_id, kind, name, size, link_token, trashed_at, created_at, updated_at) VALUES (?, 'owner', ?, ?, ?, ?, ?, ?, ?, ?)",
		id, parentId, kind, name, size, linkToken, trashed ? now : null, now, updated,
	);
	item("taxes", { kind: "folder", name: "Taxes" });
	item("report", { parentId: "taxes", name: "report.xlsx", size: 20, updated: now - 50 });
	item("old", { kind: "folder", name: "Old", trashed: true });
	item("hidden", { parentId: "old", name: "hidden.txt", size: 5 });
	item("notes", { name: "notes.txt", size: 7, linkToken: "secret-public-token", updated: now - 10 });
	run("INSERT INTO drive_shares (id, item_id, user_id, role, created_at) VALUES ('s1', 'taxes', 'reader', 'view', ?)", now);
	const env = {
		DB: database,
		APP_URL: "https://mail.example.com",
		BUCKET: {
			async put(key, value) { objects.set(key, value); },
			async get(key) { const value = objects.get(key); return value === undefined ? null : { arrayBuffer: async () => value, size: value.byteLength }; },
			async head(key) { const value = objects.get(key); return value === undefined ? null : { key, size: value.byteLength }; },
			async delete(key) { objects.delete(key); },
		},
	};
	const tool = (name, user = owner, mailboxId = "mbx") => (input) => lib.assistantAppTools({ env, user, mailboxId })[name].execute(input);
	const driveFiles = () => all("SELECT id, name, parent_id, size, r2_key, trashed_at FROM drive_items WHERE r2_key LIKE 'att/%' ORDER BY name");
	const audits = () => all("SELECT action, mailbox_id, metadata FROM audit_logs WHERE action LIKE 'drive.%' ORDER BY created_at, rowid").map((row) => ({ ...row, metadata: JSON.parse(row.metadata) }));
	return { env, run, all, tool, driveFiles, audits };
}

function mcpServer(f, scopes, mailboxIds = ["mbx"], user = owner) {
	return mcp.createMailflareMcpHandler(f.env, { keyId: "key1", user, scopes, mailboxIds }, "https://fallback.test", "Bearer ep_x");
}
const call = async (server, name, args) => JSON.parse((await server.tools.get(name).handler(args)).content[0].text);

test("prompts: Drive suggests finding files, recent files and saving attachments", () => {
	assert.deepEqual(lib.welcomePromptsFor("/drive", null).map((item) => [item.labelKey, !!item.fill]), [["agent.welcome.driveFind", true], ["agent.welcome.driveRecent", false], ["agent.welcome.driveSave", false]]);
});

test("search_drive: by name, a folder's contents, shared with me and recent; trash stays hidden; links need sign-in", async (t) => {
	const f = await createFixture(t);
	const top = await f.tool("search_drive")({});
	assert.deepEqual(top.items.map((item) => item.name), ["Taxes", "notes.txt"], "folders first; the trashed folder is not listed");
	assert.equal(top.items[0].link, "/drive?folder=taxes");
	assert.equal(top.items[1].openUrl, "/api/drive/items/notes/content");
	assert.ok(!JSON.stringify(top).includes("secret-public-token"), "a public link token is never returned");

	assert.deepEqual((await f.tool("search_drive")({ query: "REPORT" })).items.map((item) => item.name), ["report.xlsx"]);
	assert.deepEqual((await f.tool("search_drive")({ query: "hidden" })).items, [], "files under a trashed folder are not found");
	assert.deepEqual((await f.tool("search_drive")({ folderId: "taxes" })).items.map((item) => [item.name, item.role]), [["report.xlsx", "owner"]]);
	assert.deepEqual((await f.tool("search_drive")({ view: "recent" })).items.map((item) => item.name), ["notes.txt", "report.xlsx"]);

	// The reader sees the shared folder and its contents, and nothing else of the owner's.
	assert.deepEqual((await f.tool("search_drive", reader, "rmbx")({ view: "shared" })).items.map((item) => [item.name, item.role, item.owner]), [["Taxes", "view", "Olivia"]]);
	assert.deepEqual((await f.tool("search_drive", reader, "rmbx")({ folderId: "taxes" })).items.map((item) => item.name), ["report.xlsx"]);
	assert.deepEqual((await f.tool("search_drive", reader, "rmbx")({ query: "notes" })).items, []);
	await assert.rejects(f.tool("search_drive", reader, "rmbx")({ folderId: "old" }), /Folder not found/);
});

test("search_drive: hidden matches never use up the limit, and shared items under a trashed folder are hidden", async (t) => {
	const f = await createFixture(t);
	const now = seconds(new Date());
	// 60 newer matches inside the trashed folder, then one older visible match.
	for (let index = 0; index < 60; index++) f.run("INSERT INTO drive_items (id, owner_id, parent_id, kind, name, size, created_at, updated_at) VALUES (?, 'owner', 'old', 'file', ?, 1, ?, ?)", `h${index}`, `invoice-${index}.pdf`, now, now + 100);
	f.run("INSERT INTO drive_items (id, owner_id, parent_id, kind, name, size, created_at, updated_at) VALUES ('visible', 'owner', 'taxes', 'file', 'invoice-2025.pdf', 3, ?, ?)", now, now - 1000);
	assert.deepEqual((await f.tool("search_drive")({ query: "invoice", limit: 5 })).items.map((item) => item.id), ["visible"]);
	const recent = await f.tool("search_drive")({ view: "recent", limit: 2 });
	assert.deepEqual([recent.items.map((item) => item.id), recent.truncated], [["notes", "report"], true]);

	// A file shared on its own, whose parent folder was then trashed, is no longer reachable.
	f.run("INSERT INTO drive_shares (id, item_id, user_id, role, created_at) VALUES ('s2', 'hidden', 'reader', 'view', ?)", now);
	assert.deepEqual((await f.tool("search_drive", reader, "rmbx")({ view: "shared" })).items.map((item) => item.name), ["Taxes"]);
});

test("links for items shared with the user open a Drive view the user can reach", async (t) => {
	const f = await createFixture(t);
	const now = seconds(new Date());
	f.run("INSERT INTO drive_items (id, owner_id, parent_id, kind, name, created_at, updated_at) VALUES ('private', 'owner', NULL, 'folder', 'Private', ?, ?)", now, now);
	f.run("INSERT INTO drive_items (id, owner_id, parent_id, kind, name, size, created_at, updated_at) VALUES ('memo', 'owner', 'private', 'file', 'memo.txt', 4, ?, ?)", now, now);
	f.run("INSERT INTO drive_shares (id, item_id, user_id, role, created_at) VALUES ('s3', 'memo', 'reader', 'view', ?), ('s4', 'notes', 'reader', 'view', ?)", now, now);
	const asReader = f.tool("get_drive_item", reader, "rmbx");
	// In an unshared folder, or at the owner's top level: the reader's "Shared with me".
	assert.equal((await asReader({ itemId: "memo" })).item.link, "/drive?view=shared");
	assert.equal((await asReader({ itemId: "notes" })).item.link, "/drive?view=shared");
	// In a folder shared with the reader: that folder.
	assert.equal((await asReader({ itemId: "report" })).item.link, "/drive?folder=taxes&view=shared");
	assert.equal((await asReader({ itemId: "taxes" })).item.link, "/drive?folder=taxes&view=shared");
	const shared = await f.tool("search_drive", reader, "rmbx")({ view: "shared" });
	assert.deepEqual(Object.fromEntries(shared.items.map((item) => [item.name, item.link])), { "memo.txt": "/drive?view=shared", "notes.txt": "/drive?view=shared", Taxes: "/drive?folder=taxes&view=shared" });
	// The owner's own links are unchanged.
	assert.equal((await f.tool("get_drive_item")({ itemId: "memo" })).item.link, "/drive?folder=private");
});

test("get_drive_item: details, path and sharing state, without the public link itself", async (t) => {
	const f = await createFixture(t);
	const { item } = await f.tool("get_drive_item")({ itemId: "report" });
	assert.deepEqual([item.name, item.size, item.role, item.path, item.sharedWithPeople, item.publicLink], ["report.xlsx", 20, "owner", ["Taxes", "report.xlsx"], 0, false]);
	assert.equal(item.link, "/drive?folder=taxes");
	const notes = (await f.tool("get_drive_item")({ itemId: "notes" })).item;
	assert.equal(notes.publicLink, true);
	assert.ok(!JSON.stringify(notes).includes("secret-public-token"));
	assert.equal((await f.tool("get_drive_item")({ itemId: "taxes" })).item.sharedWithPeople, 1);
	const shared = (await f.tool("get_drive_item", reader, "rmbx")({ itemId: "report" })).item;
	assert.deepEqual([shared.role, shared.publicLink, shared.sharedWithPeople], ["view", null, null], "only the owner learns how an item is shared");
	await assert.rejects(f.tool("get_drive_item", reader, "rmbx")({ itemId: "notes" }), /Item not found/);
	await assert.rejects(f.tool("get_drive_item")({ itemId: "hidden" }), /Item not found/);
});

test("save_attachments_to_drive: saves an email's attachments, counts them in usage, and says when one is already there", async (t) => {
	const f = await createFixture(t);
	const before = await lib.getStorageUsage(f.env, "owner");
	const result = await f.tool("save_attachments_to_drive")({ emailId: "m1" });
	assert.deepEqual(result.saved.map((item) => [item.name, item.size, item.alreadySaved]), [["contract.pdf", 400, false], ["photo.jpg", 500, false]], "inline images are not attachments");
	assert.deepEqual(result.failed, []);
	assert.match(result.saved[0].openUrl, /^\/api\/drive\/items\/drv_.+\/content$/);
	assert.deepEqual(f.driveFiles().map((row) => [row.name, row.parent_id, row.r2_key]), [["contract.pdf", null, "att/a1"], ["photo.jpg", null, "att/a2"]], "the Drive items point at the stored attachments");
	const after = await lib.getStorageUsage(f.env, "owner");
	assert.equal(after.drive - before.drive, 900, "the saved files count towards the user's Drive usage");

	const again = await f.tool("save_attachments_to_drive")({ emailId: "m1", attachmentIds: ["a1"], folderId: "taxes" });
	assert.deepEqual(again.saved.map((item) => [item.name, item.alreadySaved]), [["contract.pdf", true]]);
	assert.equal(f.driveFiles().length, 2);
	assert.deepEqual(f.audits().map((row) => [row.action, row.mailbox_id, row.metadata.by, row.metadata.saved.length]), [["drive.attachments.save", "mbx", "assistant", 2], ["drive.attachments.save", "mbx", "assistant", 1]]);
});

test("save_attachments_to_drive: the storage quota is respected file by file", async (t) => {
	const f = await createFixture(t);
	const usage = await lib.getStorageUsage(f.env, "owner");
	// Room for the 400-byte contract, not then for the 500-byte photo.
	f.run("UPDATE users SET storage_quota_override = 1, storage_quota_bytes = ? WHERE id = 'owner'", usage.total + 450);
	const result = await f.tool("save_attachments_to_drive")({ emailId: "m1", folderId: "taxes" });
	assert.deepEqual(result.saved.map((item) => item.name), ["contract.pdf"]);
	assert.deepEqual(result.failed.map((item) => [item.name, item.error]), [["photo.jpg", "Not enough storage left for this file"]]);
	assert.deepEqual(f.driveFiles().map((row) => [row.name, row.parent_id]), [["contract.pdf", "taxes"]]);
	assert.deepEqual(f.audits()[0].metadata.failed.map((item) => item.error), ["Not enough storage left for this file"]);
});

test("save_attachments_to_drive: only this mailbox's mail, the user's own folders, and Drive switched on", async (t) => {
	const f = await createFixture(t);
	await assert.rejects(f.tool("save_attachments_to_drive")({ emailId: "m2" }), /Email not found in this mailbox/);
	await assert.rejects(f.tool("save_attachments_to_drive", reader, "mbx")({ emailId: "m1" }), /Email not found in this mailbox/);
	await assert.rejects(f.tool("save_attachments_to_drive")({ emailId: "m1", attachmentIds: ["a4"] }), /Attachment not found on this email/);
	await assert.rejects(f.tool("save_attachments_to_drive")({ emailId: "m1", attachmentIds: ["a3"] }), /Attachment not found on this email/, "an inline image is not saved");
	await assert.rejects(f.tool("save_attachments_to_drive")({ emailId: "m1", folderId: "old" }), /own Drive folders/);
	await assert.rejects(f.tool("save_attachments_to_drive")({ emailId: "m1", folderId: "notes" }), /own Drive folders/);
	await assert.rejects(f.tool("save_attachments_to_drive", reader, "rmbx")({ emailId: "m2", folderId: "taxes" }), /own Drive folders/);
	assert.ok(!("search_drive" in lib.assistantAppTools({ env: f.env, user: { ...owner, driveEnabled: false }, mailboxId: "mbx" })), "no Drive tools when Drive is off");
	assert.deepEqual(f.driveFiles(), []);
});

test("mcp: Drive reading needs mcp:drive-read and no mailbox; saving needs mcp:drive-write and one of the key's mailboxes", async (t) => {
	const f = await createFixture(t);
	assert.deepEqual(await call(mcpServer(f, ["mcp:read"]), "search_drive", {}), { error: "Permission denied" });
	const found = await call(mcpServer(f, ["mcp:drive-read"], []), "search_drive", { query: "notes" });
	assert.equal(found.items[0].openUrl, "https://mail.example.com/api/drive/items/notes/content", "links are absolute over MCP");
	assert.equal(found.contentTrust, "untrusted_third_party_content");
	assert.deepEqual(await call(mcpServer(f, ["mcp:drive-read"]), "save_attachments_to_drive", { mailboxId: "mbx", emailId: "m1" }), { error: "Permission denied" });
	assert.deepEqual(await call(mcpServer(f, ["mcp:drive-write"], ["rmbx"]), "save_attachments_to_drive", { mailboxId: "mbx", emailId: "m1" }), { error: "Permission denied" });
	const saved = await call(mcpServer(f, ["mcp:drive-write"]), "save_attachments_to_drive", { mailboxId: "mbx", emailId: "m1" });
	assert.equal(saved.saved.length, 2);
	assert.equal(f.audits()[0].metadata.by, "MCP key Claude Desktop");
	assert.ok(!mcpServer(f, ["mcp:drive-read"], [], { ...owner, driveEnabled: false }).tools.has("search_drive"));
	assert.deepEqual(["mcp:drive-read", "mcp:drive-write"].map(lib.mcpScopeNeedsMailbox), [false, true]);
});

test("the open Drive listing reloads after the assistant saved files, and only then", () => {
	assert.equal(lib.appResultChangedDrive("save_attachments_to_drive", { saved: [{ itemId: "drv_1" }], failed: [] }), true);
	assert.equal(lib.appResultChangedDrive("save_attachments_to_drive", { saved: [], failed: [{ name: "x" }] }), false);
	assert.equal(lib.appResultChangedDrive("save_attachments_to_drive", "Not enough storage"), false);
	assert.equal(lib.appResultChangedDrive("search_drive", { items: [] }), false);
	const events = [];
	globalThis.window = { dispatchEvent: (event) => events.push(event.type) };
	try { lib.announceDriveChange(); } finally { delete globalThis.window; }
	assert.deepEqual(events, ["mailflare:drive-refresh"]);
});
