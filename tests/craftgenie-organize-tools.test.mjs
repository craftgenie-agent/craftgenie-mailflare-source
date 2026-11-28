// CraftGenie fork (#7): agent and MCP tools that manage labels, folders and mailbox rules.
// The real tool layer runs against SQLite with every migration applied; the MCP server runs
// with a recording McpServer, so its scope checks execute as shipped without a transport.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-organize-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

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
			export * from "./src/lib/organize/tools";
			export * from "./src/lib/organize/requests";
			export * from "./src/lib/organize/describe-utils";
			export * from "./src/lib/organize/client-events";
			export { processRuleApplyJob } from "./src/lib/rules/apply-existing";
			export { resolveInboxRuleDestination } from "./src/lib/email/routing";
			export { createLabel } from "./src/lib/labels/service";
			export { getDb } from "./src/db";
		`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(outDir, "organize.mjs"),
});
await build({
	...common,
	entryPoints: { database: join(root, "server/runtime/sqlite-database.ts"), migrate: join(root, "server/runtime/migrate.ts") },
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
});
// Everything in server.ts except the organize tools is stubbed out.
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
	"@/lib/calendar/tools": `export const CALENDAR_TOOL_NAMES = []; export const calendarToolDescriptions = {}; export const calendarToolSchemas = {}; export const calendarToolScope = () => "mcp:calendar-read"; export const runCalendarTool = () => { throw new Error("not under test"); };`,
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
const lib = await load("organize");
const mcp = await load("mcp");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const seconds = (date) => Math.floor(date.getTime() / 1000);
const owner = { id: "owner", role: "user", email: "owner@example.com", calendarEnabled: false };
const reader = { id: "reader", role: "user", email: "reader@example.com", calendarEnabled: false };
const stranger = { id: "stranger", role: "user", email: "stranger@example.com", calendarEnabled: false };
const SCOPE = "mcp:organize-settings";

/**
 * `owner` owns the shared `support` mailbox; `reader` reads it; `stranger` has a mailbox of
 * their own. An MCP key "Claude Desktop" of `owner` covers `support`.
 */
async function createFixture(t) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const now = seconds(new Date());
	const run = (sql, ...params) => database.db.prepare(sql).run(...params);
	const all = (sql, ...params) => database.db.prepare(sql).all(...params);
	for (const [id, name] of [["owner", "Olivia"], ["reader", "Ravi"], ["stranger", "Sam"]]) {
		run("INSERT INTO users (id, email, name, password_hash, spam_protection_enabled, created_at) VALUES (?, ?, ?, 'x', 0, ?)", id, `${id}@example.com`, name, now);
	}
	run("INSERT INTO license_settings (id, instance_id, plan, state, updated_at) VALUES ('default', 'instance', 'team', 'active', ?) ON CONFLICT (id) DO UPDATE SET plan = 'team', state = 'active'", now);
	run("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.com', 'zone', 'active', ?)", now);
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('support', 'owner', 'd1', 'support', 'shared', ?)", now);
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('elsewhere', 'stranger', 'd1', 'stranger', 'personal', ?)", now);
	run("INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('ma1', 'support', 'reader', 'read_only', ?)", now);
	run("INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, scopes, created_at) VALUES ('key1', 'mcp', 'owner', 'Claude Desktop', 'ep_x', 'h', ?, ?)", JSON.stringify(["mcp:read", SCOPE]), now);
	let clock = now - 1000;
	const addMessage = (id, { mailboxId = "support", from = "maya@acme.test", subject = "Help", status = "received", folderId = null } = {}) => run(
		"INSERT INTO messages (id, mailbox_id, user_id, direction, from_addr, to_addr, subject, text_body, status, folder_id, created_at) VALUES (?, ?, (SELECT user_id FROM mailboxes WHERE id = ?), 'inbound', ?, ?, ?, 'body', ?, ?, ?)",
		id, mailboxId, mailboxId, from, `${mailboxId}@example.com`, subject, status, folderId, clock++,
	);
	const queue = [];
	const env = { DB: database, OUTBOUND_QUEUE: { send: async (message) => { queue.push(message); } }, APP_URL: "https://mail.example.com" };
	const db = lib.getDb(env);
	const assistant = (user = owner, mailboxId = "support") => ({ env, user, mailboxId, actor: { kind: "assistant" } });
	const viaKey = (user = owner, mailboxId = "support") => ({ env, user, mailboxId, actor: { kind: "mcp", keyId: "key1", keyName: "Claude Desktop" } });
	const audits = () => all("SELECT action, actor_user_id, mailbox_id, metadata FROM audit_logs WHERE action LIKE 'organize.%' ORDER BY created_at, rowid").map((row) => ({ ...row, metadata: JSON.parse(row.metadata) }));
	const rules = () => all("SELECT * FROM routing_rules WHERE mailbox_id = 'support'");
	const labelIdsOf = (messageId) => all("SELECT label_id FROM message_labels WHERE message_id = ?", messageId).map((row) => row.label_id);
	/** Runs the queued "apply to existing" chunks to the end, as the queue consumer would. */
	const drainQueue = async () => { while (queue.length) await lib.processRuleApplyJob(env, queue.shift()); };
	const principal = (scopes, mailboxIds = ["support"]) => ({ keyId: "key1", user: owner, scopes, mailboxIds });
	const mcpTools = (scopes, mailboxIds) => mcp.createMailflareMcpHandler(env, principal(scopes, mailboxIds), "https://mail.example.com", "Bearer x").tools;
	const callMcp = async (tools, name, args) => {
		const result = await tools.get(name).handler(args);
		return { isError: result.isError, value: JSON.parse(result.content[0].text) };
	};
	return { database, db, env, run, all, addMessage, assistant, viaKey, audits, rules, labelIdsOf, drainQueue, mcpTools, callMcp, queue };
}

const taxesRule = { matchField: "email", matchOperator: "contains", matchValue: "accountant@ledger.test", destination: "archive", labelName: "Taxes" };

test("organize tools: one definition, served to the assistant and to MCP keys with the organize scope", async (t) => {
	const { assistant, mcpTools } = await createFixture(t);
	const names = [...lib.ORGANIZE_TOOL_NAMES].sort();
	for (const required of ["manage_labels", "manage_folders", "manage_rules", "label_emails", "move_emails_to_folder", "preview_rule", "apply_rule_to_existing"]) {
		assert.ok(names.includes(required), `${required} is an organize tool`);
	}
	const agentTools = lib.organizeAgentTools({ env: assistant().env, user: owner, mailboxId: "support" });
	assert.deepEqual(Object.keys(agentTools).sort(), names, "the assistant gets every organize tool");
	const viaAssistant = await agentTools.manage_rules.execute({ action: "create", rule: taxesRule });
	assert.equal(viaAssistant.status, "pending_approval");
	assert.equal((await lib.getOrganizeRequest(assistant().env, owner, viaAssistant.requestId)).actor, "assistant");
	const tools = mcpTools(["mcp:read", SCOPE]);
	for (const name of names) assert.ok(tools.has(name), `MCP registers ${name}`);
	// The MCP input is the shared schema plus the mailbox the key acts on.
	for (const name of names) {
		const shape = tools.get(name).config.inputSchema.shape;
		assert.ok(shape.mailboxId, `${name} takes mailboxId over MCP`);
		for (const key of Object.keys(lib.organizeToolSchemas[name].shape)) assert.ok(shape[key], `${name}.${key} comes from the shared schema`);
	}
});

test("organize tools: a key without the organize scope, or outside its mailboxes, is refused", async (t) => {
	const { mcpTools, callMcp, rules, audits, run } = await createFixture(t);
	// mcp:organize (mark read, move) is not enough: managing labels, folders and rules is a separate, opt-in scope.
	const withoutScope = mcpTools(["mcp:read", "mcp:draft", "mcp:organize", "mcp:request-send"]);
	for (const name of lib.ORGANIZE_TOOL_NAMES) {
		if (!withoutScope.has(name)) continue;
		const { isError, value } = await callMcp(withoutScope, name, { mailboxId: "support", action: "list" });
		assert.equal(isError, true, name);
		assert.equal(value.error, "Permission denied", name);
	}
	const created = await callMcp(withoutScope, "manage_rules", { mailboxId: "support", action: "create", rule: taxesRule });
	assert.equal(created.isError, true);

	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('other', 'owner', 'd1', 'other', 'shared', 0)");
	const scoped = mcpTools(["mcp:read", SCOPE], ["support"]);
	const outside = await callMcp(scoped, "manage_labels", { mailboxId: "other", action: "list" });
	assert.deepEqual(outside, { isError: true, value: { error: "Permission denied" } });
	assert.equal(rules().length, 0);
	assert.deepEqual(audits(), []);
});

test("organize tools: input is validated", async (t) => {
	const { assistant } = await createFixture(t);
	const run = (name, input) => lib.runOrganizeTool(assistant(), name, input);
	await assert.rejects(run("manage_labels", { action: "explode" }));
	await assert.rejects(run("manage_labels", { action: "create" }), /name/i);
	await assert.rejects(run("manage_labels", { action: "rename", name: "x" }), /labelId/i);
	await assert.rejects(run("manage_folders", { action: "create", name: "" }));
	await assert.rejects(run("manage_rules", { action: "create" }), /rule/i);
	await assert.rejects(run("manage_rules", { action: "update", rule: taxesRule }), /ruleId/i);
	await assert.rejects(run("manage_rules", { action: "create", rule: { ...taxesRule, matchValue: "   " } }));
	await assert.rejects(run("manage_rules", { action: "create", rule: { ...taxesRule, destination: "folder" } }), /folder/i);
	await assert.rejects(run("manage_rules", { action: "create", rule: { matchField: "email", matchValue: "x@y.test", destination: "keep" } }), /does nothing|choose/i);
	await assert.rejects(run("label_emails", { emailIds: Array.from({ length: 21 }, (_, i) => `m${i}`), labelName: "Taxes", operation: "add" }));
	await assert.rejects(run("label_emails", { emailIds: [], labelName: "Taxes", operation: "add" }));
	await assert.rejects(run("preview_rule", {}), /rule/i);
});

test("organize tools: forwarding and domain-scope rules stay admin-only", async (t) => {
	const { assistant, run, rules, all } = await createFixture(t);
	const call = (input) => lib.runOrganizeTool(assistant(), "manage_rules", input);
	await assert.rejects(call({ action: "create", rule: { ...taxesRule, destination: "forward", forwardTo: "me@elsewhere.test" } }));
	await assert.rejects(call({ action: "create", scope: "domain", rule: taxesRule }), /domain/i);
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_value, action, created_at) VALUES ('domrule', 'owner', 'd1', 'domain', '*', '*', 'reject', 0)");
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_value, action, mailbox_id, forward_to, created_at) VALUES ('fwd', 'owner', 'd1', 'mailbox', 'x', 'x', 'forward', 'support', 'out@elsewhere.test', 0)");
	for (const action of ["update", "enable", "disable", "delete"]) {
		await assert.rejects(call({ action, ruleId: "domrule", rule: { matchValue: "y" } }), /not found/i, action);
	}
	await assert.rejects(call({ action: "update", ruleId: "fwd", rule: { matchValue: "y" } }), /forward/i);
	await assert.rejects(lib.runOrganizeTool(assistant(), "apply_rule_to_existing", { ruleId: "domrule" }), /not found/i);
	const listed = await call({ action: "list" });
	assert.deepEqual(listed.rules.map((rule) => rule.id), ["fwd"], "domain rules are never listed");
	assert.equal(all("SELECT count(*) AS n FROM agent_organize_requests")[0].n, 0);
	assert.equal(rules().length, 1);
});

test("organize tools: a user can't touch another user's rules, labels or folders", async (t) => {
	const { assistant, db, run, rules } = await createFixture(t);
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_value, action, mailbox_id, mark_read, created_at) VALUES ('r1', 'owner', 'd1', 'mailbox', 'x', 'x', 'store', 'support', 1, 0)");
	run("INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES ('f1', 'owner', 'support', 'Receipts', '#2563eb', 0)");
	const label = (await lib.createLabel(db, owner, { name: "Taxes", mailboxId: "support" })).label;

	// The stranger names the owner's mailbox: refused like a missing mailbox.
	for (const [name, input] of [
		["manage_rules", { action: "list" }],
		["manage_labels", { action: "list" }],
		["manage_folders", { action: "list" }],
	]) await assert.rejects(lib.runOrganizeTool(assistant(stranger), name, input), /not found|permission/i, name);
	// From their own mailbox, the owner's objects do not exist.
	const own = assistant(stranger, "elsewhere");
	await assert.rejects(lib.runOrganizeTool(own, "manage_rules", { action: "delete", ruleId: "r1" }), /not found/i);
	await assert.rejects(lib.runOrganizeTool(own, "manage_labels", { action: "rename", labelId: label.id, name: "Mine" }), /not found/i);
	await assert.rejects(lib.runOrganizeTool(own, "manage_folders", { action: "delete", folderId: "f1" }), /not found/i);
	// Reading the mailbox is not managing it.
	await assert.rejects(lib.runOrganizeTool(assistant(reader), "manage_rules", { action: "list" }), /not found|permission/i);
	await assert.rejects(lib.runOrganizeTool(assistant(reader), "manage_folders", { action: "create", name: "Mine" }), /not found|permission/i);
	assert.equal(rules().length, 1);
});

test("organize tools: a rule created by a tool is pending and inactive until the user confirms it", async (t) => {
	const { env, viaKey, mcpTools, callMcp, rules, audits, all } = await createFixture(t);
	const tools = mcpTools(["mcp:read", SCOPE]);
	const { isError, value } = await callMcp(tools, "manage_rules", { mailboxId: "support", action: "create", rule: taxesRule });
	assert.equal(isError, false, JSON.stringify(value));
	assert.equal(value.status, "pending_approval");
	assert.match(value.reviewUrl, /^https:\/\/mail\.example\.com\/agent\/organize-review\/[^/]+$/);
	assert.match(value.summary, /accountant@ledger\.test/);
	assert.match(value.summary, /Taxes/);
	assert.match(value.summary, /archive/i);

	// Nothing exists yet, and delivery does not apply it.
	assert.equal(rules().length, 0);
	assert.equal(all("SELECT count(*) AS n FROM labels")[0].n, 0, "the label is created on approval, not before");
	const before = await lib.resolveInboxRuleDestination(lib.getDb(env), { mailboxId: "support", toAddress: "support@example.com", fromAddress: "accountant@ledger.test", subject: "Q3" });
	assert.deepEqual(before, { status: "received", folderId: null, labelIds: [], markRead: false, markStarred: false });

	const request = await lib.getOrganizeRequest(env, owner, value.requestId);
	assert.equal(request.status, "pending");
	assert.equal(request.actor, "MCP key Claude Desktop");
	assert.equal(request.kind, "rule.create");

	const confirmed = await lib.confirmOrganizeRequest(env, owner, value.requestId);
	assert.equal(confirmed.status, "approved");
	const [rule] = rules();
	assert.equal(rule.enabled, 1);
	assert.equal(rule.scope, "mailbox");
	assert.equal(rule.match_field, "email");
	assert.equal(rule.match_value, "accountant@ledger.test");
	assert.equal(rule.action, "archive");
	const [label] = all("SELECT id, name, user_id FROM labels");
	assert.deepEqual([label.name, label.user_id], ["Taxes", "owner"]);
	assert.equal(rule.label_id, label.id);

	const afterwards = await lib.resolveInboxRuleDestination(lib.getDb(env), { mailboxId: "support", toAddress: "support@example.com", fromAddress: "accountant@ledger.test", subject: "Q3" });
	assert.deepEqual(afterwards, { status: "archived", folderId: null, labelIds: [label.id], markRead: false, markStarred: false });

	// Approving twice does not create a second rule.
	await lib.confirmOrganizeRequest(env, owner, value.requestId).catch(() => null);
	assert.equal(rules().length, 1);
	const actions = audits().map((row) => row.action);
	assert.deepEqual(actions, ["organize.request", "organize.label.create", "organize.rule.create"]);
	for (const row of audits()) assert.equal(row.metadata.by, "MCP key Claude Desktop");
	assert.equal(audits().at(-1).metadata.approvedBy, "owner");
	void viaKey;
});

test("organize tools: changing, enabling, disabling and deleting a rule wait for confirmation", async (t) => {
	const { env, assistant, run, rules } = await createFixture(t);
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_value, action, mailbox_id, mark_read, created_at) VALUES ('r1', 'owner', 'd1', 'mailbox', 'news@', 'news@', 'store', 'support', 1, 0)");
	const call = (input) => lib.runOrganizeTool(assistant(), "manage_rules", input);

	const update = await call({ action: "update", ruleId: "r1", rule: { destination: "trash" } });
	assert.equal(update.status, "pending_approval");
	assert.equal(rules()[0].action, "store", "unchanged until approved");
	await lib.confirmOrganizeRequest(env, owner, update.requestId);
	assert.equal(rules()[0].action, "trash");
	assert.equal(rules()[0].match_value, "news@", "fields left out keep their values");
	assert.equal(rules()[0].mark_read, 1);

	const disable = await call({ action: "disable", ruleId: "r1" });
	assert.equal(rules()[0].enabled, 1);
	await lib.confirmOrganizeRequest(env, owner, disable.requestId);
	assert.equal(rules()[0].enabled, 0);
	const enable = await call({ action: "enable", ruleId: "r1" });
	await lib.confirmOrganizeRequest(env, owner, enable.requestId);
	assert.equal(rules()[0].enabled, 1);

	// A request made against an older version of the rule is not applied.
	const stale = await call({ action: "update", ruleId: "r1", rule: { matchValue: "promo@" } });
	run("UPDATE routing_rules SET match_value = 'changed@', pattern = 'changed@' WHERE id = 'r1'");
	await assert.rejects(lib.confirmOrganizeRequest(env, owner, stale.requestId), /changed/i);
	assert.equal(rules()[0].match_value, "changed@");

	const remove = await call({ action: "delete", ruleId: "r1" });
	assert.equal(rules().length, 1);
	const rejected = await lib.rejectOrganizeRequest(env, owner, remove.requestId);
	assert.equal(rejected.status, "rejected");
	await assert.rejects(lib.confirmOrganizeRequest(env, owner, remove.requestId));
	assert.equal(rules().length, 1);
	const again = await call({ action: "delete", ruleId: "r1" });
	await lib.confirmOrganizeRequest(env, owner, again.requestId);
	assert.equal(rules().length, 0);

	// Only the user the request belongs to can approve it.
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_value, action, mailbox_id, mark_read, created_at) VALUES ('r2', 'owner', 'd1', 'mailbox', 'x', 'x', 'store', 'support', 1, 0)");
	const foreign = await call({ action: "delete", ruleId: "r2" });
	await assert.rejects(lib.confirmOrganizeRequest(env, stranger, foreign.requestId), /not found/i);
	await assert.rejects(lib.getOrganizeRequest(env, stranger, foreign.requestId), /not found/i);
	assert.equal(rules().length, 1);
});

test("organize tools: the preview count is what applying the rule changes", async (t) => {
	const { env, assistant, addMessage, labelIdsOf, drainQueue, all, rules } = await createFixture(t);
	for (let index = 0; index < 13; index += 1) addMessage(`tax${index}`, { from: "Ledger <accountant@ledger.test>", subject: `Statement ${index}` });
	addMessage("archived-tax", { from: "accountant@ledger.test", status: "archived" });
	addMessage("trashed-tax", { from: "accountant@ledger.test", status: "trash" });
	addMessage("other", { from: "friend@else.test" });
	addMessage("theirs", { mailboxId: "elsewhere", from: "accountant@ledger.test" });

	const preview = await lib.runOrganizeTool(assistant(), "preview_rule", { rule: taxesRule });
	assert.equal(preview.count, 14);
	assert.equal(preview.sample.length, 10, "a sample of 10");
	for (const item of preview.sample) {
		assert.match(item.from, /accountant@ledger\.test/);
		assert.equal(typeof item.subject, "string");
	}
	assert.match(preview.description, /Taxes/);

	const created = await lib.runOrganizeTool(assistant(), "manage_rules", { action: "create", rule: taxesRule, applyToExisting: true });
	assert.equal(created.status, "pending_approval");
	assert.equal(created.matchCount, 14);
	await lib.confirmOrganizeRequest(env, owner, created.requestId);
	await drainQueue();
	const [job] = all("SELECT status, total, processed, changed FROM rule_jobs");
	assert.deepEqual(job, { status: "completed", total: 14, processed: 14, changed: 14 });
	const [{ id: labelId }] = all("SELECT id FROM labels WHERE name = 'Taxes'");
	assert.deepEqual(labelIdsOf("tax0"), [labelId]);
	assert.deepEqual(labelIdsOf("trashed-tax"), []);
	assert.deepEqual(labelIdsOf("theirs"), []);
	assert.equal(all("SELECT status FROM messages WHERE id = 'tax0'")[0].status, "archived");

	// apply_rule_to_existing on its own is pending too, with the same count in its summary.
	const ruleId = rules()[0].id;
	const previewExisting = await lib.runOrganizeTool(assistant(), "preview_rule", { ruleId });
	assert.equal(previewExisting.count, 14);
	const apply = await lib.runOrganizeTool(assistant(), "apply_rule_to_existing", { ruleId });
	assert.equal(apply.status, "pending_approval");
	assert.equal(apply.matchCount, 14);
	assert.equal(all("SELECT count(*) AS n FROM rule_jobs")[0].n, 1, "no run before approval");
	await lib.confirmOrganizeRequest(env, owner, apply.requestId);
	await drainQueue();
	assert.equal(all("SELECT count(*) AS n FROM rule_jobs")[0].n, 2);
});

test("organize tools: applying to existing mail is checked before a rule changes, and a failed start after it is reported, not hidden", async (t) => {
	const { env, assistant, run, rules, all, addMessage } = await createFixture(t);
	addMessage("n1", { from: "news@list.test" });
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_value, action, mailbox_id, mark_read, created_at) VALUES ('r1', 'owner', 'd1', 'mailbox', 'news@', 'news@', 'store', 'support', 1, 0)");
	const now = Math.floor(Date.now() / 1000);
	run("INSERT INTO rule_jobs (id, user_id, mailbox_id, rule_id, status, created_at, updated_at) VALUES ('job1', 'owner', 'support', 'r1', 'running', ?, ?)", now, now);

	// A run of this rule is in progress: the update is refused before the rule is touched.
	const update = await lib.runOrganizeTool(assistant(), "manage_rules", { action: "update", ruleId: "r1", rule: { destination: "archive" }, applyToExisting: true });
	await assert.rejects(lib.confirmOrganizeRequest(env, owner, update.requestId), /already being applied/i);
	assert.equal(rules()[0].action, "store", "the rule is unchanged");
	assert.equal((await lib.getOrganizeRequest(env, owner, update.requestId)).status, "failed");

	// The rule is saved but the run cannot be queued: the request is approved, and says what did not happen.
	const create = await lib.runOrganizeTool(assistant(), "manage_rules", { action: "create", rule: { matchValue: "promo@", destination: "trash" }, applyToExisting: true });
	const broken = { ...env, OUTBOUND_QUEUE: { send: async () => { throw new Error("queue unavailable"); } } };
	const result = await lib.confirmOrganizeRequest(broken, owner, create.requestId);
	assert.equal(result.status, "approved");
	assert.match(result.applyError, /queue unavailable/);
	assert.equal(rules().length, 2, "the rule was created");
	const stored = await lib.getOrganizeRequest(env, owner, create.requestId);
	assert.equal(stored.status, "approved");
	assert.match(stored.error, /not applied to existing mail/i);
	assert.equal(all("SELECT count(*) AS n FROM rule_jobs WHERE rule_id != 'r1'")[0].n, 0);
});

test("organize tools: a run over existing mail keeps doing what was approved when the rule changes meanwhile", async (t) => {
	const { env, assistant, addMessage, rules, all, queue } = await createFixture(t);
	for (let index = 0; index < 6; index += 1) addMessage(`p${index}`, { from: "promo@shop.test" });
	const created = await lib.runOrganizeTool(assistant(), "manage_rules", { action: "create", rule: { matchValue: "promo@shop.test", destination: "archive" }, applyToExisting: true });
	await lib.confirmOrganizeRequest(env, owner, created.requestId);
	const ruleId = rules()[0].id;
	// First chunk of two runs as approved.
	await lib.processRuleApplyJob(env, queue.shift(), { chunkSize: 2 });
	// The rule is changed (approved, without a new run) while the run is still going.
	const update = await lib.runOrganizeTool(assistant(), "manage_rules", { action: "update", ruleId, rule: { destination: "trash" } });
	await lib.confirmOrganizeRequest(env, owner, update.requestId);
	assert.equal(rules()[0].action, "trash");
	while (queue.length) await lib.processRuleApplyJob(env, queue.shift(), { chunkSize: 2 });
	assert.deepEqual([...new Set(all("SELECT status FROM messages WHERE from_addr = 'promo@shop.test'").map((row) => row.status))], ["archived"], "every message got what the approved run said");
	assert.equal(all("SELECT status FROM rule_jobs")[0].status, "completed");
});

test("organize tools: the assistant panel refreshes the mailbox after a change that happened at once", () => {
	assert.equal(lib.organizeResultChangedMailbox("label_emails", { changed: 2, labelId: "l" }), true);
	assert.equal(lib.organizeResultChangedMailbox("move_emails_to_folder", { moved: 1 }), true);
	assert.equal(lib.organizeResultChangedMailbox("manage_labels", { label: { id: "l", name: "Taxes" } }), true);
	assert.equal(lib.organizeResultChangedMailbox("manage_folders", { deleted: true, folderId: "f" }), true);
	assert.equal(lib.organizeResultChangedMailbox("manage_labels", { labels: [] }), false, "a list changes nothing");
	assert.equal(lib.organizeResultChangedMailbox("manage_folders", { status: "pending_approval", reviewUrl: "/x" }), false, "a proposal changes nothing yet");
	assert.equal(lib.organizeResultChangedMailbox("manage_rules", { status: "pending_approval" }), false);
	assert.equal(lib.organizeResultChangedMailbox("preview_rule", { count: 3 }), false);
	assert.equal(lib.organizeResultChangedMailbox("list_emails", { emails: [] }), false);
	assert.equal(lib.organizeResultChangedMailbox("label_emails", "Mailbox not found"), false, "a failure changes nothing");
});

test("organize tools: labels and folders; deleting one with mail in it waits for confirmation", async (t) => {
	const { env, assistant, addMessage, labelIdsOf, all, audits } = await createFixture(t);
	const run = (name, input) => lib.runOrganizeTool(assistant(), name, input);

	const label = await run("manage_labels", { action: "create", name: "Receipts" });
	assert.equal(label.label.name, "Receipts");
	const renamed = await run("manage_labels", { action: "rename", labelId: label.label.id, name: "Bills" });
	assert.equal(renamed.label.name, "Bills");
	assert.deepEqual((await run("manage_labels", { action: "list" })).labels.map((item) => item.name), ["Bills"]);

	const folder = await run("manage_folders", { action: "create", name: "Accounting" });
	assert.equal(folder.folder.name, "Accounting");
	await assert.rejects(run("manage_folders", { action: "create", name: "Accounting" }), /exists/i);
	const renamedFolder = await run("manage_folders", { action: "rename", folderId: folder.folder.id, name: "Finance" });
	assert.equal(renamedFolder.folder.name, "Finance");

	addMessage("m1");
	addMessage("m2");
	// Small actions on messages the user named happen at once.
	const labelled = await run("label_emails", { emailIds: ["m1", "m2"], labelId: label.label.id, operation: "add" });
	assert.equal(labelled.changed, 2);
	assert.deepEqual(labelIdsOf("m1"), [label.label.id]);
	const moved = await run("move_emails_to_folder", { emailIds: ["m1"], folderName: "Finance" });
	assert.equal(moved.moved, 1);
	assert.deepEqual(all("SELECT status, folder_id FROM messages WHERE id = 'm1'")[0], { status: "received", folder_id: folder.folder.id });

	// A label or folder with mail in it is deleted only after confirmation.
	const deleteLabel = await run("manage_labels", { action: "delete", labelId: label.label.id });
	assert.equal(deleteLabel.status, "pending_approval");
	assert.match(deleteLabel.summary, /2 messages/);
	assert.equal(all("SELECT count(*) AS n FROM labels")[0].n, 1);
	await lib.confirmOrganizeRequest(env, owner, deleteLabel.requestId);
	assert.equal(all("SELECT count(*) AS n FROM labels")[0].n, 0);
	assert.deepEqual(labelIdsOf("m1"), []);

	const deleteFolder = await run("manage_folders", { action: "delete", folderId: folder.folder.id });
	assert.equal(deleteFolder.status, "pending_approval");
	await lib.confirmOrganizeRequest(env, owner, deleteFolder.requestId);
	assert.equal(all("SELECT count(*) AS n FROM folders")[0].n, 0);
	assert.deepEqual(all("SELECT status, folder_id FROM messages WHERE id = 'm1'")[0], { status: "received", folder_id: null }, "its mail goes back to the inbox");

	// Empty ones go at once.
	const empty = await run("manage_labels", { action: "create", name: "Empty" });
	assert.deepEqual(await run("manage_labels", { action: "delete", labelId: empty.label.id }), { deleted: true, labelId: empty.label.id });
	const emptyFolder = await run("manage_folders", { action: "create", name: "Empty" });
	assert.deepEqual(await run("manage_folders", { action: "delete", folderId: emptyFolder.folder.id }), { deleted: true, folderId: emptyFolder.folder.id });

	const actions = audits().map((row) => row.action);
	for (const action of ["organize.label.create", "organize.label.rename", "organize.folder.create", "organize.folder.rename", "organize.messages.label", "organize.messages.move", "organize.request", "organize.label.delete", "organize.folder.delete"]) {
		assert.ok(actions.includes(action), `${action} is audited`);
	}
	for (const row of audits()) {
		assert.equal(row.metadata.by, "assistant");
		assert.equal(row.actor_user_id, "owner");
		assert.equal(row.mailbox_id, "support");
	}
});

test("organize tools: rules can archive, and the plain-language summary says what a rule does", () => {
	assert.equal(
		lib.describeRule({ matchField: "email", matchOperator: "contains", matchValue: "accountant@ledger.test", destination: "archive", labelName: "Taxes", markRead: true, markStarred: false }),
		'When the sender or recipient address contains "accountant@ledger.test": add the label "Taxes", archive it, mark it read.',
	);
	assert.equal(
		lib.describeRule({ matchField: "title", matchOperator: "exact", matchValue: "Weekly digest", destination: "folder", folderName: "Newsletters", markRead: false, markStarred: true }),
		'When the subject is "Weekly digest": move it to the folder "Newsletters", star it.',
	);
	assert.equal(
		lib.describeRule({ matchField: "content", matchOperator: "contains", matchValue: "unsubscribe", destination: "trash" }),
		'When the message text contains "unsubscribe": move it to Trash.',
	);
});
