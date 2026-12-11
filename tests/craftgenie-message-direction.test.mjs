// CraftGenie fork: in a mixed list (label, starred, archived, search, a custom
// folder) a sent message must be visibly different from a received one. These are
// the pure rules the list row renders: which message the user sent, what the
// sender column says, and the participant line for a conversation of both.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-message-direction-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export {
				formatThreadParticipants,
				getMessageDirection,
				getMessageParty,
				isMessageSentByMe,
				isMixedDirectionList,
				isMixedThread,
			} from "./src/components/messages/utils.ts";
			export { buildThreadParticipants } from "./src/lib/messages/thread-participants.ts";
			export { createTranslator } from "./src/lib/i18n/utils.ts";
		`,
		resolveDir: root,
		sourcefile: "message-direction-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});

const {
	formatThreadParticipants,
	getMessageDirection,
	getMessageParty,
	isMessageSentByMe,
	isMixedDirectionList,
	isMixedThread,
	buildThreadParticipants,
	createTranslator,
} = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const en = JSON.parse(readFileSync(join(root, "src/lib/i18n/en.json"), "utf8"));
const bg = JSON.parse(readFileSync(join(root, "public/locales/bg.json"), "utf8"));
const t = createTranslator("en", en);
const tBg = createTranslator("bg", bg);

const ownAddresses = ["admin@example.com", "sales@example.com"];
const sent = {
	direction: "outbound",
	status: "sent",
	fromAddr: `"Admin" <admin@example.com>`,
	toAddr: `"Maya Chen" <maya@acme.test>`,
	fromContactName: "Admin",
	toContactName: "Maya Chen",
};
const received = {
	direction: "inbound",
	status: "received",
	fromAddr: `"Maya Chen" <maya@acme.test>`,
	toAddr: `"Admin" <admin@example.com>`,
	fromContactName: "Maya Chen",
	toContactName: "Admin",
};

test("a sent message is recognised from its own data, not its display name", () => {
	assert.equal(isMessageSentByMe(sent, ownAddresses), true, "stored direction");
	assert.equal(isMessageSentByMe({ direction: "inbound", status: "received", fromAddr: "admin@example.com" }, ownAddresses), true, "From is one of the user's addresses");
	assert.equal(isMessageSentByMe({ direction: "inbound", status: "received", fromAddr: `"Admin" <sales@example.com>` }, ownAddresses), true, "From is an alias");
	assert.equal(isMessageSentByMe({ direction: "inbound", status: "sent", fromAddr: "maya@acme.test" }, []), true, "the Sent mailbox");
	assert.equal(isMessageSentByMe(received, ownAddresses), false);
});

test("a label view says where sent mail went and who sent received mail", () => {
	const options = { mixedDirections: true, ownAddresses };
	assert.equal(getMessageParty(sent, "inbox", options), "To: Maya Chen");
	assert.equal(getMessageParty(received, "inbox", options), "Maya Chen");
	assert.equal(getMessageParty(sent, "inbox", { ...options, t: tBg }), "До: Maya Chen");
});

test("the Sent folder keeps naming the recipient, now with the To: prefix", () => {
	assert.equal(getMessageParty(sent, "sent", { mixedDirections: true, ownAddresses }), "To: Maya Chen");
	assert.equal(getMessageParty(sent, "scheduled", { mixedDirections: true, ownAddresses }), "To: Maya Chen");
});

test("an unambiguous list keeps the bare account name for sent mail", () => {
	assert.equal(getMessageParty(sent, "inbox", { mixedDirections: false, currentAccountName: "Admin", ownAddresses }), "Admin");
});

test("a conversation of both directions shows its participants like Gmail", () => {
	const participants = [
		{ self: true, name: null },
		{ self: false, name: "Ivan Petrov" },
	];
	assert.equal(isMixedThread(participants), true);
	assert.equal(isMixedThread([{ self: true, name: null }]), false);
	assert.equal(isMixedThread([{ self: false, name: "Ivan Petrov" }]), false);
	const message = { ...sent, threadParticipants: participants };
	assert.equal(getMessageParty(message, "inbox", { mixedDirections: true, ownAddresses }), "me, Ivan Petrov");
	assert.equal(getMessageParty(message, "inbox", { mixedDirections: true, ownAddresses, t: tBg }), "аз, Ivan Petrov");
	assert.equal(formatThreadParticipants(participants), "me, Ivan Petrov");
	assert.equal(getMessageDirection(message, true, ownAddresses), null, "a mixed thread has no single direction");
});

test("the direction icon follows the row and is absent where the list has one direction", () => {
	assert.equal(getMessageDirection(sent, true, ownAddresses), "sent");
	assert.equal(getMessageDirection(received, true, ownAddresses), "received");
	assert.equal(getMessageDirection(sent, false, ownAddresses), null);
	assert.equal(getMessageDirection(received, false, ownAddresses), null);
	const draft = { ...sent, status: "draft" };
	assert.equal(getMessageDirection(draft, true, ownAddresses), null, "a draft is not sent mail");
	assert.equal(getMessageParty(draft, "inbox", { mixedDirections: true, ownAddresses }), "Draft", "even in a custom folder");
});

test("only lists that can mix directions are treated as mixed", () => {
	for (const folder of ["starred", "snoozed", "archived", "trash", "spam"]) {
		assert.equal(isMixedDirectionList({ folder }), true, folder);
	}
	assert.equal(isMixedDirectionList({ folder: "inbox", labelId: "l1" }), true, "label view");
	assert.equal(isMixedDirectionList({ folder: "inbox", folderId: "f1" }), true, "custom folder");
	for (const folder of ["inbox", "sent", "scheduled", "drafts"]) {
		assert.equal(isMixedDirectionList({ folder }), false, folder);
	}
});

test("the conversation participant list is built from the thread's members", () => {
	const members = [
		{ direction: "outbound", fromAddr: `"Admin" <admin@example.com>` },
		{ direction: "inbound", fromAddr: `"Ivan Petrov" <ivan@example.test>` },
		{ direction: "inbound", fromAddr: `"Ivan Petrov" <ivan@example.test>` },
		{ direction: "outbound", fromAddr: `"Admin" <sales@example.com>` },
		{ direction: "inbound", fromAddr: `other@example.test` },
	];
	assert.deepEqual(buildThreadParticipants(members), [
		{ self: true, name: null },
		{ self: false, name: "Ivan Petrov" },
		{ self: false, name: "other" },
	]);
	assert.deepEqual(
		buildThreadParticipants(members, (fromAddr) => fromAddr.includes("ivan") ? "Иван Петров" : null),
		[
			{ self: true, name: null },
			{ self: false, name: "Иван Петров" },
			{ self: false, name: "other" },
		],
	);
	assert.deepEqual(buildThreadParticipants([{ direction: "outbound", fromAddr: "admin@example.com" }]), [{ self: true, name: null }]);
});

test("the new texts exist in English and Bulgarian", () => {
	assert.equal(t("list.toParty", { name: "Ivan" }), "To: Ivan");
	assert.equal(t("list.me"), "me");
	assert.equal(t("list.sent"), "Sent");
	assert.equal(t("list.received"), "Received");
	assert.equal(tBg("list.toParty", { name: "Иван" }), "До: Иван");
	assert.equal(tBg("list.me"), "аз");
	assert.equal(tBg("list.sent"), "Изпратено");
	assert.equal(tBg("list.received"), "Получено");
});
