import { sql } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { kit } from "./kits";

// Written once against the dialect kit (see kits.ts): SQLite by default, PostgreSQL or MySQL when
// DATABASE_URL selects one. Everything below is typed as SQLite, which is the shape the app queries.
const { table: sqliteTable, text, integer, bool, timestamp, autoId, index, uniqueIndex, primaryKey, desc, nowSeconds } = kit;

export const users = sqliteTable("users", {
	id: text("id").primaryKey(),
	email: text("email").notNull().unique(),
	resetEmail: text("reset_email"),
	forwardingEmail: text("forwarding_email"),
	/**
	 * A bcrypt hash, or PASSWORDLESS_PASSWORD_HASH when the account signs in only
	 * with passkeys. Kept NOT NULL so the column needs no lossy table rebuild on
	 * SQLite; every password check goes through password.ts, which rejects the
	 * sentinel.
	 */
	passwordHash: text("password_hash").notNull(),
	name: text("name").notNull(),
	bookingUsername: text("booking_username"),
	timeZone: text("time_zone"),
	// CraftGenie fork: the interface language chosen in Settings; null follows the browser (Accept-Language).
	locale: text("locale"),
	avatarKey: text("avatar_key"),
	role: text("role", { enum: ["admin", "user"] }).notNull().default("user"),
	// Exactly one account is the primary admin: the one created during setup.
	// They own administrator management and can hand the role to another account.
	isPrimaryAdmin: bool("is_primary_admin").notNull().default(false),
	disabled: bool("disabled").notNull().default(false),
	canManageMailboxes: bool("can_manage_mailboxes").notNull().default(false),
	// Capabilities the primary admin grants to other admins.
	canManageDomains: bool("can_manage_domains").notNull().default(false),
	canManageUsers: bool("can_manage_users").notNull().default(false),
	// Apps an admin can hide per account. Off removes the nav entry and blocks the app's API.
	calendarEnabled: bool("calendar_enabled").notNull().default(true),
	driveEnabled: bool("drive_enabled").notNull().default(true),
	keyboardShortcutsEnabled: bool("keyboard_shortcuts_enabled").notNull().default(true),
	spamProtectionEnabled: bool("spam_protection_enabled").notNull().default(true),
	/** Days a message may stay in Trash or Spam before the scheduled purge deletes it; null keeps it forever. */
	trashRetentionDays: integer("trash_retention_days"),
	// CraftGenie storage quota (src/lib/quota): an override of the default in app_settings when set
	// (null bytes = unlimited), and the highest warning already sent (0, 80, 95 or 100 percent).
	storageQuotaOverride: bool("storage_quota_override").notNull().default(false),
	storageQuotaBytes: integer("storage_quota_bytes"),
	storageWarningLevel: integer("storage_warning_level").notNull().default(0),
	// Off shows the mailbox only. On shows Name <mailbox> on To, Cc, and Bcc.
	showFullRecipientAddresses: bool("show_full_recipient_addresses").notNull().default(false),
	// When the reader loads remote images and styles without being asked: always ask, only for senders not yet allowed, or always.
	remoteContentMode: text("remote_content_mode", { enum: ["ask", "new_sender", "allow"] }).notNull().default("allow"),
	// TOTP second factor. The secret is written at enrolment and only counts
	// once the user has proven a code from their authenticator.
	totpSecret: text("totp_secret"),
	totpEnabled: bool("totp_enabled").notNull().default(false),
	totpConfirmedAt: timestamp("totp_confirmed_at"),
	/**
	 * Password sign-ins must prove a second factor (a passkey or TOTP/recovery
	 * code). Passkey sign-ins already satisfy it, so they need no extra step.
	 */
	requireSecondFactor: bool("require_second_factor").notNull().default(false),
	/** Kept current by passkey_credentials triggers; lets the database reject the last-method removal. */
	passkeyCount: integer("passkey_count").notNull().default(0),
	/**
	 * Bumped whenever a sign-in method or second-factor policy changes. Step-up
	 * grants capture the value they were issued under, so a proof obtained
	 * before a security change cannot be replayed after it.
	 */
	securityVersion: integer("security_version").notNull().default(0),
	lastSignInAt: timestamp("last_sign_in_at"),
	// CraftGenie fork: when the account chose "Not now" on the post-sign-in passkey prompt.
	// Null means never; the prompt is hidden for 30 days after this instant.
	passkeyNudgeDismissedAt: timestamp("passkey_nudge_dismissed_at"),
	// Set when an admin deletes the account. The account is also `disabled` and can be restored until the
	// retention window ends, after which the scheduled purge removes it and its data.
	deletedAt: timestamp("deleted_at"),
	createdByUserId: text("created_by_user_id").references((): AnySQLiteColumn => users.id, { onDelete: "set null" }),
	createdAt: timestamp("created_at")
		.notNull()
		.$defaultFn(() => new Date()),
}, (t) => [
	uniqueIndex("users_booking_username_idx").on(t.bookingUsername),
	index("users_created_by_idx").on(t.createdByUserId),
]);

export const domains = sqliteTable(
	"domains",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		hostname: text("hostname").notNull(),
		zoneId: text("zone_id").notNull(),
		status: text("status", { enum: ["pending", "active", "error"] })
			.notNull()
			.default("pending"),
		routingStatus: text("routing_status"),
		sendingSubdomainTag: text("sending_subdomain_tag"),
		sendingProvider: text("sending_provider", { enum: ["none", "cloudflare", "resend", "ses"] }).notNull().default("none"),
		receivingProvider: text("receiving_provider", { enum: ["none", "cloudflare", "resend", "ses"] }).notNull().default("cloudflare"),
		sendingRequested: bool("sending_requested").notNull().default(false),
		sendingEnabled: bool("sending_enabled").notNull().default(false),
		routingEnabled: bool("routing_enabled").notNull().default(false),
		/** The operator skipped adding/checking DNS; set until they confirm the records exist. */
		dnsSkipped: bool("dns_skipped").notNull().default(false),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("domains_hostname_idx").on(t.hostname),
		index("domains_user_idx").on(t.userId),
	],
);

export const mailboxes = sqliteTable(
	"mailboxes",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		domainId: text("domain_id")
			.notNull()
			.references(() => domains.id, { onDelete: "cascade" }),
		localPart: text("local_part").notNull(),
		displayName: text("display_name"),
		signature: text("signature"),
		autoReplyEnabled: bool("auto_reply_enabled").notNull().default(false),
		autoReplySubject: text("auto_reply_subject").notNull().default("Out of office"),
		autoReplyBody: text("auto_reply_body").notNull().default(""),
		avatarKey: text("avatar_key"),
		type: text("type", { enum: ["personal", "shared"] }).notNull().default("personal"),
		useAllDomains: bool("use_all_domains").notNull().default(true),
		disabled: bool("disabled").notNull().default(false),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [uniqueIndex("mailboxes_address_idx").on(t.domainId, t.localPart), index("mailboxes_user_idx").on(t.userId)],
);

export const mailboxAliases = sqliteTable(
	"mailbox_aliases",
	{
		id: text("id").primaryKey(),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		domainId: text("domain_id")
			.notNull()
			.references(() => domains.id, { onDelete: "cascade" }),
		localPart: text("local_part").notNull(),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("mailbox_aliases_address_idx").on(t.domainId, t.localPart),
		index("mailbox_aliases_mailbox_idx").on(t.mailboxId),
	],
);

export const autoReplyDeliveries = sqliteTable(
	"auto_reply_deliveries",
	{
		id: text("id").primaryKey(),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		recipient: text("recipient").notNull(),
		sentAt: timestamp("sent_at").notNull(),
	},
	(t) => [
		uniqueIndex("auto_reply_deliveries_mailbox_recipient_idx").on(t.mailboxId, t.recipient),
		index("auto_reply_deliveries_sent_idx").on(t.sentAt),
	],
);

export const mailboxAccess = sqliteTable(
	"mailbox_access",
	{
		id: text("id").primaryKey(),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		permission: text("permission", { enum: ["read_only", "send_as", "send_on_behalf", "full_access"] })
			.notNull()
			.default("read_only"),
		createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("mailbox_access_mailbox_user_idx").on(t.mailboxId, t.userId),
		index("mailbox_access_user_idx").on(t.userId),
		index("mailbox_access_mailbox_idx").on(t.mailboxId),
		index("mailbox_access_created_by_idx").on(t.createdByUserId),
	],
);

export const contacts = sqliteTable(
	"contacts",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		email: text("email").notNull(),
		displayName: text("display_name"),
		avatarKey: text("avatar_key"),
		source: text("source", { enum: ["manual", "inbound", "outbound"] })
			.notNull()
			.default("inbound"),
		blocked: bool("blocked").notNull().default(false),
		// Set when the user allows remote content from this sender; "new_sender" mode loads it without asking afterwards.
		remoteContentAllowed: bool("remote_content_allowed").notNull().default(false),
		lastSeenAt: timestamp("last_seen_at"),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("contacts_user_email_idx").on(t.userId, t.email),
		index("contacts_user_idx").on(t.userId),
	],
);

export const folders = sqliteTable(
	"folders",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		color: text("color").notNull().default("#2563eb"),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("folders_mailbox_name_idx").on(t.mailboxId, t.name),
		index("folders_user_idx").on(t.userId),
		index("folders_mailbox_idx").on(t.mailboxId),
	],
);

export const jmapMailboxRevisions = sqliteTable("jmap_mailbox_revisions", {
	mailboxId: text("mailbox_id").primaryKey(),
	revision: integer("revision").notNull().default(0),
});

/**
 * JMAP change log, written only by the `jmap_changes_*` triggers of migration
 * 0064: one row per created, updated or destroyed Email (and per folder or
 * mailbox change), so `Email/changes`, `Mailbox/changes` and `Thread/changes`
 * return real deltas. `seq` is the state; rows older than the retention
 * window are pruned and `jmap_change_floor` records the last pruned seq.
 */
export const jmapChanges = sqliteTable(
	"jmap_changes",
	{
		seq: autoId("seq"),
		mailboxId: text("mailbox_id").notNull(),
		objectType: text("object_type", { enum: ["email", "mailbox"] }).notNull(),
		objectId: text("object_id").notNull(),
		threadId: text("thread_id"),
		change: text("change", { enum: ["created", "updated", "destroyed"] }).notNull(),
		createdAt: integer("created_at").notNull().default(nowSeconds),
	},
	(table) => [index("jmap_changes_mailbox_seq_idx").on(table.mailboxId, table.seq)],
);

export const jmapChangeFloor = sqliteTable("jmap_change_floor", {
	id: integer("id").primaryKey(),
	seq: integer("seq").notNull().default(0),
});

export const apiKeys = sqliteTable("api_keys", {
	id: text("id").primaryKey(),
	/** `device` keys come from a mobile sign-in (`/api/auth/device`) and are listed under Devices. */
	kind: text("kind", { enum: ["legacy", "mcp", "device"] }).notNull().default("legacy"),
	userId: text("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	name: text("name").notNull(),
	prefix: text("prefix").notNull(),
	/**
	 * bcrypt for keys issued before SHA-256 lookups. Newer keys store the same
	 * SHA-256 hex as `keySha256` so creation does not run bcrypt either.
	 */
	keyHash: text("key_hash").notNull(),
	/**
	 * SHA-256 hex of the secret. High-entropy API keys and app passwords are
	 * verified with this so auth stays inside the Workers free-tier CPU limit.
	 * Null on rows that only have a bcrypt hash.
	 */
	keySha256: text("key_sha256"),
	scopes: text("scopes").notNull(),
	mailboxScopeEnabled: bool("mailbox_scope_enabled").notNull().default(false),
	createdAt: timestamp("created_at")
		.notNull()
		.$defaultFn(() => new Date()),
	lastUsedAt: timestamp("last_used_at"),
}, (t) => [index("api_keys_user_idx").on(t.userId), uniqueIndex("api_keys_key_sha256_idx").on(t.keySha256)]);

export const messages = sqliteTable(
	"messages",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		mailboxId: text("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
		direction: text("direction", { enum: ["inbound", "outbound"] }).notNull(),
		providerMessageId: text("provider_message_id"),
		folderId: text("folder_id").references(() => folders.id, { onDelete: "set null" }),
		fromAddr: text("from_addr").notNull(),
		toAddr: text("to_addr").notNull(),
		ccAddr: text("cc_addr"),
		bccAddr: text("bcc_addr"),
		/** Full Reply-To header, comma-joined. Replies go here instead of `fromAddr` when set. */
		replyTo: text("reply_to"),
		subject: text("subject"),
		snippet: text("snippet"),
		textBody: text("text_body"),
		htmlBody: text("html_body"),
		rawR2Key: text("raw_r2_key"),
		/** Bytes of the raw MIME at rawR2Key, for the storage quota; null until set at intake or by the backfill. */
		rawSize: integer("raw_size"),
		status: text("status").notNull().default("received"),
		read: bool("read").notNull().default(false),
		starred: bool("starred").notNull().default(false),
		snoozedUntil: timestamp("snoozed_until"),
		threadId: text("thread_id"),
		// RFC 5322 threading headers, kept so replies land in the right conversation
		// and so outgoing replies can carry them on to the recipient's client.
		inReplyTo: text("in_reply_to"),
		references: text("references_header"),
		/** Whether the message offers a way to unsubscribe (List-Unsubscribe header or a body link), so lists can show the action without reading the raw MIME. */
		hasUnsubscribe: bool("has_unsubscribe").notNull().default(false),
		/** The user's answer to the calendar invitation this message carries: accepted, tentative or declined; null until answered. */
		inviteResponse: text("invite_response"),
		spamScore: integer("spam_score"),
		spamVerdict: text("spam_verdict", { enum: ["inbox", "suspicious", "spam"] }),
		spamSignals: text("spam_signals"),
		spamAnalyzedAt: timestamp("spam_analyzed_at"),
		spamAnalysisError: text("spam_analysis_error"),
		/** When the message last entered Trash or Spam; maintained by triggers (migration 0053). */
		trashedAt: timestamp("trashed_at"),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		index("messages_user_created_idx").on(t.userId, t.createdAt),
		index("messages_mailbox_idx").on(t.mailboxId),
		index("messages_folder_idx").on(t.folderId),
		index("messages_thread_idx").on(t.mailboxId, t.threadId),
		index("messages_provider_message_idx").on(t.mailboxId, t.providerMessageId),
		index("messages_raw_r2_key_idx").on(t.rawR2Key),
		index("messages_trashed_at_idx").on(t.trashedAt),
		// The five-minute snooze wake clears expired snoozes; this keeps that sweep off the heap.
		index("messages_snoozed_idx").on(t.snoozedUntil),
		index("messages_inbox_page_idx").on(
			t.mailboxId,
			t.status,
			t.folderId,
			desc(t.createdAt),
			desc(t.id),
		),
		index("messages_thread_key_idx").on(
			t.mailboxId,
			t.status,
			t.folderId,
			sql`coalesce(${t.threadId}, ${t.id})`,
			t.createdAt,
		),
		index("messages_mailbox_thread_key_idx").on(t.mailboxId, sql`coalesce(${t.threadId}, ${t.id})`),
		index("messages_nav_cover_idx").on(
			t.mailboxId,
			t.status,
			t.folderId,
			desc(t.createdAt),
			desc(t.id),
			t.direction,
			t.read,
			t.threadId,
			t.snoozedUntil,
		),
		// Covering index for the folder-counts GROUP BY: lets the counts
		// endpoint stream grouped rows straight off the index instead of
		// sorting the whole table.
		index("messages_counts_cover_idx").on(
			t.mailboxId,
			t.folderId,
			t.direction,
			t.status,
			t.read,
			t.starred,
			t.snoozedUntil,
		),
		// Conversation paging partitions by coalesce(thread_id, id) and orders
		// each partition by created_at desc, so the thread key must precede
		// created_at for the index to feed the window in sorted order. The
		// snoozed_until filter rides the tail column and never touches the
		// table.
		index("messages_conv_cover_idx").on(
			t.mailboxId,
			t.status,
			sql`coalesce(${t.threadId}, ${t.id})`,
			t.createdAt,
			t.id,
			t.snoozedUntil,
		),
	],
);

/**
 * The per-account storage usage counter (CraftGenie fork). Triggers on `messages`, `message_attachments`
 * and `drive_items` keep `mail_bytes` and `drive_bytes` equal to the stored bytes in the same statement
 * that changes them, so the quota check on every inbound message is one indexed read instead of a sum over
 * the mailbox. Derived data: excluded from backups, rebuilt by restore and by the recount job.
 */
export const storageUsage = sqliteTable("storage_usage", {
	userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
	mailBytes: integer("mail_bytes").notNull().default(0),
	driveBytes: integer("drive_bytes").notNull().default(0),
	updatedAt: timestamp("updated_at").notNull().$defaultFn(() => new Date()),
});

/**
 * Per-message bytes stored outside the original MIME (CraftGenie fork): the sum of its attachments
 * that have their own object. Triggers keep it and the account counter in step; the message's delete
 * trigger reads it back so every byte is returned. Derived, like storage_usage, so it is not backed up.
 */
export const messageStorage = sqliteTable("message_storage", {
	messageId: text("message_id").primaryKey(),
	bytes: integer("bytes").notNull().default(0),
});

/**
 * Stored folder counters (CraftGenie fork): one row per mailbox and count bucket, kept by triggers on
 * `messages` in the same statement that inserts, deletes or moves mail, so `/api/messages/counts` reads a
 * handful of rows instead of grouping the whole mailbox. `bucket` is a system folder name, `starred`,
 * `all` (the mailbox total) or `folder` with `folder_id` set. `mailbox_id` and `folder_id` are `''` for
 * a null value, and `unread` only counts inbound mail. Derived data: excluded from backups, rebuilt by
 * restore, the backfill and the recounts.
 */
export const messageCounts = sqliteTable(
	"message_counts",
	{
		mailboxId: text("mailbox_id").notNull().default(""),
		userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
		bucket: text("bucket", {
			enum: ["all", "inbox", "starred", "snoozed", "sent", "drafts", "archived", "spam", "trash", "folder"],
		}).notNull(),
		folderId: text("folder_id").notNull().default(""),
		total: integer("total").notNull().default(0),
		unread: integer("unread").notNull().default(0),
	},
	(t) => [
		primaryKey({ columns: [t.mailboxId, t.userId, t.bucket, t.folderId] }),
		index("message_counts_user_idx").on(t.userId),
	],
);

export const spamTokenStats = sqliteTable(
	"spam_token_stats",
	{
		mailboxId: text("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
		token: text("token").notNull(),
		spamCount: integer("spam_count").notNull().default(0),
		hamCount: integer("ham_count").notNull().default(0),
		updatedAt: timestamp("updated_at").notNull().$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("spam_token_stats_mailbox_token_idx").on(t.mailboxId, t.token),
		index("spam_token_stats_mailbox_idx").on(t.mailboxId),
	],
);

export const spamReputation = sqliteTable(
	"spam_reputation",
	{
		mailboxId: text("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
		type: text("type", { enum: ["email", "domain", "fingerprint"] }).notNull(),
		key: text("key").notNull(),
		messagesSeen: integer("messages_seen").notNull().default(0),
		spamCount: integer("spam_count").notNull().default(0),
		hamCount: integer("ham_count").notNull().default(0),
		firstSeenAt: timestamp("first_seen_at").notNull().$defaultFn(() => new Date()),
		lastSeenAt: timestamp("last_seen_at").notNull().$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("spam_reputation_mailbox_type_key_idx").on(t.mailboxId, t.type, t.key),
		index("spam_reputation_mailbox_idx").on(t.mailboxId),
	],
);

export const spamFeedback = sqliteTable(
	"spam_feedback",
	{
		messageId: text("message_id").primaryKey().references(() => messages.id, { onDelete: "cascade" }),
		mailboxId: text("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
		actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "set null" }),
		classification: text("classification", { enum: ["spam", "ham"] }).notNull(),
		trainingTokens: text("training_tokens").notNull(),
		reputationKeys: text("reputation_keys").notNull(),
		tokenizerVersion: integer("tokenizer_version").notNull().default(1),
		createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
		updatedAt: timestamp("updated_at").notNull().$defaultFn(() => new Date()),
	},
	(t) => [
		index("spam_feedback_mailbox_idx").on(t.mailboxId),
		index("spam_feedback_actor_user_idx").on(t.actorUserId),
	],
);

export const messageAttachments = sqliteTable(
	"message_attachments",
	{
		id: text("id").primaryKey(),
		messageId: text("message_id")
			.notNull()
			.references(() => messages.id, { onDelete: "cascade" }),
		filename: text("filename").notNull(),
		contentType: text("content_type").notNull(),
		size: integer("size").notNull(),
		disposition: text("disposition", { enum: ["attachment", "inline"] })
			.notNull()
			.default("attachment"),
		contentId: text("content_id"),
		/**
		 * The attachment's own object. Null when its bytes are read from the message's original MIME
		 * (CraftGenie fork: received and imported mail stores each attachment once, see the raw_* columns).
		 */
		r2Key: text("r2_key").unique(),
		/** Index in the parsed message's attachment list; set when the bytes live in the original MIME. */
		rawPart: integer("raw_part"),
		/** Where the encoded part sits in the original MIME, when located exactly; else it is re-parsed. */
		rawOffset: integer("raw_offset"),
		rawLength: integer("raw_length"),
		/** `base64`, `quoted-printable` or `identity`, as postal-mime decodes it. */
		rawEncoding: text("raw_encoding"),
		/** Set when the attachment is moved to the Drive trash; hidden from the email until restored, purged after 30 days. */
		trashedAt: timestamp("trashed_at"),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [index("message_attachments_message_idx").on(t.messageId)],
);

export const sharedAttachmentLinks = sqliteTable("shared_attachment_links", {
	id: text("id").primaryKey(),
	attachmentId: text("attachment_id").notNull().references(() => messageAttachments.id, { onDelete: "cascade" }).unique(),
	expiresAt: timestamp("expires_at").notNull(),
	createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
});

export const outboundJobs = sqliteTable("outbound_jobs", {
	id: text("id").primaryKey(),
	userId: text("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	messageId: text("message_id").references(() => messages.id, { onDelete: "set null" }),
	status: text("status", { enum: ["queued", "sending", "sent", "failed"] }).notNull().default("queued"),
	payload: text("payload").notNull(),
	error: text("error"),
	scheduledAt: timestamp("scheduled_at"),
	createdAt: timestamp("created_at")
		.notNull()
		.$defaultFn(() => new Date()),
	updatedAt: timestamp("updated_at")
		.notNull()
		.$defaultFn(() => new Date()),
}, (t) => [
	index("outbound_jobs_user_idx").on(t.userId),
	index("outbound_jobs_message_idx").on(t.messageId),
]);

/** One row per sent message that carries an open-tracking pixel; the token is the pixel URL's secret. */
export const messageTracking = sqliteTable(
	"message_tracking",
	{
		token: text("token").primaryKey(),
		messageId: text("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
		/** Opens that were not classified as automated prefetches. */
		openCount: integer("open_count").notNull().default(0),
		firstOpenedAt: timestamp("first_opened_at"),
		lastOpenedAt: timestamp("last_opened_at"),
		createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
	},
	(t) => [uniqueIndex("message_tracking_message_idx").on(t.messageId)],
);

/** Hostname under a domain that serves its read-receipt pixels, so the pixel matches the sender. Kept out of `domains` so sending works before the migration. */
export const domainTrackingHosts = sqliteTable(
	"domain_tracking_hosts",
	{
		domainId: text("domain_id").primaryKey().references(() => domains.id, { onDelete: "cascade" }),
		hostname: text("hostname").notNull(),
		createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
	},
	(t) => [uniqueIndex("domain_tracking_hosts_hostname_idx").on(t.hostname)],
);

export const messageOpens = sqliteTable(
	"message_opens",
	{
		id: text("id").primaryKey(),
		token: text("token").notNull().references(() => messageTracking.token, { onDelete: "cascade" }),
		openedAt: timestamp("opened_at").notNull(),
		client: text("client"),
		device: text("device"),
		country: text("country"),
		city: text("city"),
		automated: bool("automated").notNull().default(false),
	},
	(t) => [index("message_opens_token_idx").on(t.token, t.openedAt)],
);

/**
 * Per-user composer defaults. Kept out of `users` because every session
 * lookup selects the whole users row, which would fail before the migration.
 */
export const userComposePreferences = sqliteTable("user_compose_preferences", {
	userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
	trackOpensDefault: bool("track_opens_default").notNull().default(false),
	undoSendSeconds: integer("undo_send_seconds").notNull().default(15),
	updatedAt: timestamp("updated_at").notNull().$defaultFn(() => new Date()),
});

/**
 * "Remind me if there is no reply": a sent message whose thread comes back to the
 * inbox at `dueAt` unless an inbound message joined the thread after it.
 */
export const followUps = sqliteTable(
	"follow_ups",
	{
		id: text("id").primaryKey(),
		messageId: text("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
		userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
		dueAt: timestamp("due_at").notNull(),
		status: text("status", { enum: ["pending", "due", "replied", "dismissed"] }).notNull().default("pending"),
		createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("follow_ups_message_idx").on(t.messageId),
		index("follow_ups_status_due_idx").on(t.status, t.dueAt),
		index("follow_ups_user_status_idx").on(t.userId, t.status),
	],
);

/**
 * Notes on a conversation, shared with everyone who can read the mailbox.
 * `threadKey` is the conversation key the message list uses: the thread id, or
 * the lone message's id when the conversation was never threaded. `messageId`
 * is set when the note is about one email of the conversation.
 */
export const conversationNotes = sqliteTable(
	"conversation_notes",
	{
		id: text("id").primaryKey(),
		mailboxId: text("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
		threadKey: text("thread_key").notNull(),
		messageId: text("message_id").references(() => messages.id, { onDelete: "set null" }),
		html: text("html").notNull(),
		authorUserId: text("author_user_id").references((): AnySQLiteColumn => users.id, { onDelete: "set null" }),
		createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
		updatedAt: timestamp("updated_at").notNull().$defaultFn(() => new Date()),
	},
	(t) => [
		index("conversation_notes_mailbox_thread_idx").on(t.mailboxId, t.threadKey, t.createdAt),
		index("conversation_notes_message_idx").on(t.messageId),
		index("conversation_notes_author_idx").on(t.authorUserId),
	],
);

/**
 * Labels a user tags messages with (CraftGenie fork, #6). Unlike folders they are
 * per user, not per mailbox, and a message carries any number of them. A message
 * can only carry labels of its mailbox's owner, so a shared mailbox's labels
 * belong to the account that owns it and everyone with access sees them.
 */
export const labels = sqliteTable(
	"labels",
	{
		id: text("id").primaryKey(),
		userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		// labelNameKey(name), kept by the app: names are unique and searched case-insensitively with
		// the same Unicode folding everywhere, which SQLite's lower() (ASCII only) cannot give.
		nameKey: text("name_key").notNull(),
		color: text("color").notNull().default("#64748b"),
		sortOrder: integer("sort_order").notNull().default(0),
		createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
	},
	(t) => [uniqueIndex("labels_user_name_key_idx").on(t.userId, t.nameKey), index("labels_user_sort_idx").on(t.userId, t.sortOrder)],
);

/** Which labels a message carries; rows go with either side. Triggers log each change for JMAP (keywords). */
export const messageLabels = sqliteTable(
	"message_labels",
	{
		messageId: text("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
		labelId: text("label_id").notNull().references(() => labels.id, { onDelete: "cascade" }),
		createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
	},
	(t) => [uniqueIndex("message_labels_message_label_idx").on(t.messageId, t.labelId), index("message_labels_label_idx").on(t.labelId)],
);

export const emailTemplates = sqliteTable(
	"email_templates",
	{
		id: text("id").primaryKey(),
		userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		subject: text("subject").notNull().default(""),
		textBody: text("text_body").notNull().default(""),
		createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
		updatedAt: timestamp("updated_at").notNull().$defaultFn(() => new Date()),
	},
	(t) => [index("email_templates_user_idx").on(t.userId)],
);

export const calendarEvents = sqliteTable(
	"calendar_events",
	{
		id: text("id").primaryKey(),
		userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
		mailboxId: text("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
		title: text("title").notNull(),
		description: text("description").notNull().default(""),
		location: text("location").notNull().default(""),
		attendees: text("attendees").notNull().default("[]"),
		color: text("color").notNull().default("blue"),
		repeat: text("repeat", { enum: ["none", "daily", "weekly", "monthly", "weekdays"] }).notNull().default("none"),
		repeatDays: text("repeat_days").notNull().default("[]"),
		repeatAnchorDay: integer("repeat_anchor_day"),
		repeatUntil: timestamp("repeat_until"),
		excludedOccurrences: text("excluded_occurrences").notNull().default("[]"),
		timeZone: text("time_zone"),
		startsAt: timestamp("starts_at").notNull(),
		endsAt: timestamp("ends_at").notNull(),
		/** Minutes before an occurrence's start to send a push reminder; null means no reminder. */
		reminderMinutes: integer("reminder_minutes"),
		/** Start of the latest occurrence a reminder was sent for; dedupes the five-minute cron. */
		lastRemindedStart: timestamp("last_reminded_start"),
		/** null for events the user made; "needs-action", "tentative" or "accepted" for events created from an emailed invitation. */
		responseStatus: text("response_status"),
		/** Message that carried the invitation, so the calendar can answer it. */
		inviteMessageId: text("invite_message_id"),
		/** Lower-case address of the sender whose invitation created the event; only that sender's mail may change it. */
		inviteSender: text("invite_sender"),
		/** SEQUENCE of the invitation revision the event reflects, so an older revision arriving late is ignored. */
		inviteSequence: integer("invite_sequence"),
		/** JSON map of guest address to accepted, tentative or declined, filled from their replies to an invitation this user sent. */
		attendeeResponses: text("attendee_responses"),
		createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
		updatedAt: timestamp("updated_at").notNull().$defaultFn(() => new Date()),
	},
	(t) => [
		index("calendar_events_user_starts_idx").on(t.userId, t.startsAt),
		index("calendar_events_mailbox_idx").on(t.mailboxId),
	],
);

export const bookingEvents = sqliteTable(
	"booking_events",
	{
		id: text("id").primaryKey(),
		userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		slug: text("slug").notNull().default(""),
		description: text("description").notNull().default(""),
		color: text("color").notNull().default("#2563eb"),
		hostIds: text("host_ids").notNull().default("[]"),
		durationMinutes: integer("duration_minutes").notNull(),
		location: text("location").notNull().default(""),
		weekdays: text("weekdays").notNull().default("[1,2,3,4,5]"),
		startTime: text("start_time").notNull().default("09:00"),
		endTime: text("end_time").notNull().default("17:00"),
		timeRanges: text("time_ranges").notNull().default('[{"startTime":"09:00","endTime":"17:00"}]'),
		timeZone: text("time_zone").notNull().default("UTC"),
		enabled: bool("enabled").notNull().default(true),
		createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
		updatedAt: timestamp("updated_at").notNull().$defaultFn(() => new Date()),
	},
	(t) => [index("booking_events_user_idx").on(t.userId), uniqueIndex("booking_events_user_slug_idx").on(t.userId, t.slug)],
);

/**
 * A booking event's own guest confirmation. Kept out of `booking_events` because the public booking page selects
 * the whole row, which would fail before the migration; an empty subject or body falls back to the built-in text.
 */
export const bookingConfirmationTemplates = sqliteTable("booking_confirmation_templates", {
	eventId: text("event_id").primaryKey().references(() => bookingEvents.id, { onDelete: "cascade" }),
	subject: text("subject").notNull().default(""),
	body: text("body").notNull().default(""),
	updatedAt: timestamp("updated_at").notNull().$defaultFn(() => new Date()),
});

export const routingRules = sqliteTable(
	"routing_rules",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		domainId: text("domain_id")
			.notNull()
			.references(() => domains.id, { onDelete: "cascade" }),
		// "mailbox" rules run after delivery and file the message into a folder or system status.
		// "domain" rules run during address resolution and can catch-all, forward, or reject.
		scope: text("scope", { enum: ["mailbox", "domain"] }).notNull().default("mailbox"),
		name: text("name"),
		enabled: bool("enabled").notNull().default(true),
		pattern: text("pattern").notNull(),
		matchField: text("match_field", {
			enum: ["email", "content", "title", "sender", "recipient"],
		})
			.notNull()
			.default("email"),
		matchOperator: text("match_operator", {
			enum: ["contains", "exact", "starts_with", "ends_with", "regex"],
		})
			.notNull()
			.default("contains"),
		matchValue: text("match_value").notNull().default(""),
		mailboxId: text("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
		folderId: text("folder_id").references(() => folders.id, { onDelete: "set null" }),
		// "archive" (CraftGenie fork, #7): mailbox rules only, files the message under Archived.
		action: text("action", { enum: ["store", "forward", "reject", "spam", "trash", "archive"] }).notNull().default("store"),
		// Mailbox rules only (CraftGenie fork, #6): actions applied besides the move. A `store`
		// rule without a folder that sets one of these leaves the message where it is.
		labelId: text("label_id").references((): AnySQLiteColumn => labels.id, { onDelete: "set null" }),
		markRead: bool("mark_read").notNull().default(false),
		markStarred: bool("mark_starred").notNull().default(false),
		forwardTo: text("forward_to"),
		// Forward actions drop the message by default; keepCopy also delivers it to the mailbox.
		keepCopy: bool("keep_copy").notNull().default(false),
		rejectReason: text("reject_reason"),
		priority: integer("priority").notNull().default(0),
		lastMatchedAt: timestamp("last_matched_at"),
		matchCount: integer("match_count").notNull().default(0),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		index("routing_rules_domain_scope_idx").on(t.domainId, t.scope, t.enabled),
		index("routing_rules_mailbox_idx").on(t.mailboxId),
		index("routing_rules_priority_idx").on(t.priority),
		index("routing_rules_user_idx").on(t.userId),
		index("routing_rules_folder_idx").on(t.folderId),
		index("routing_rules_label_idx").on(t.labelId),
	],
);

export const webhooks = sqliteTable("webhooks", {
	id: text("id").primaryKey(),
	userId: text("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	description: text("description"),
	url: text("url").notNull(),
	secret: text("secret").notNull(),
	events: text("events").notNull(),
	enabled: bool("enabled").notNull().default(true),
	maxAttempts: integer("max_attempts").notNull().default(5),
	createdAt: timestamp("created_at")
		.notNull()
		.$defaultFn(() => new Date()),
}, (t) => [index("webhooks_user_idx").on(t.userId)]);

export const webhookDeliveries = sqliteTable(
	"webhook_deliveries",
	{
		id: text("id").primaryKey(),
		webhookId: text("webhook_id")
			.notNull()
			.references(() => webhooks.id, { onDelete: "cascade" }),
		eventType: text("event_type").notNull(),
		payload: text("payload").notNull(),
		// pending | delivered | failed | retrying | exhausted
		status: text("status").notNull().default("pending"),
		attempts: integer("attempts").notNull().default(0),
		responseStatus: integer("response_status"),
		error: text("error"),
		durationMs: integer("duration_ms"),
		lastAttemptAt: timestamp("last_attempt_at"),
		nextRetryAt: timestamp("next_retry_at"),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		index("webhook_deliveries_webhook_idx").on(t.webhookId, t.createdAt),
		index("webhook_deliveries_status_idx").on(t.status),
	],
);

export const sessions = sqliteTable("sessions", {
	id: text("id").primaryKey(),
	userId: text("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	tokenHash: text("token_hash").notNull().unique(),
	expiresAt: timestamp("expires_at").notNull(),
	createdAt: timestamp("created_at")
		.notNull()
		.$defaultFn(() => new Date()),
}, (t) => [index("sessions_user_idx").on(t.userId)]);

/** A native app's push registration (APNs), owned by the device's API key. */
export const pushDevices = sqliteTable(
	"push_devices",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		apiKeyId: text("api_key_id")
			.notNull()
			.references(() => apiKeys.id, { onDelete: "cascade" }),
		platform: text("platform", { enum: ["apns"] }).notNull(),
		token: text("token").notNull(),
		environment: text("environment", { enum: ["production", "sandbox"] }).notNull().default("production"),
		topic: text("topic").notNull(),
		/** Base64 raw P-256 public key; previews are encrypted to it. */
		publicKey: text("public_key"),
		previews: bool("previews").notNull().default(true),
		/** The app's own id for this account; echoed in pushes so a tap opens the right account. */
		clientRef: text("client_ref"),
		createdAt: timestamp("created_at").notNull(),
		updatedAt: timestamp("updated_at").notNull(),
	},
	(table) => [
		uniqueIndex("push_devices_platform_token_user_idx").on(table.platform, table.token, table.userId),
		index("push_devices_user_idx").on(table.userId),
		index("push_devices_api_key_idx").on(table.apiKeyId),
	],
);

export const pushSubscriptions = sqliteTable(
	"push_subscriptions",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		sessionId: text("session_id")
			.notNull()
			.references(() => sessions.id, { onDelete: "cascade" }),
		endpoint: text("endpoint").notNull(),
		p256dh: text("p256dh").notNull(),
		auth: text("auth").notNull(),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
		updatedAt: timestamp("updated_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("push_subscriptions_endpoint_idx").on(t.endpoint),
		index("push_subscriptions_user_idx").on(t.userId),
		index("push_subscriptions_session_idx").on(t.sessionId),
	],
);

/** Single-use links mailed to a user's recovery address. Only the hash is stored. */
export const passwordResetTokens = sqliteTable(
	"password_reset_tokens",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		tokenHash: text("token_hash").notNull().unique(),
		expiresAt: timestamp("expires_at").notNull(),
		usedAt: timestamp("used_at"),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [index("password_reset_tokens_user_idx").on(t.userId)],
);

/** One-time backup codes for accounts with TOTP, hashed like session tokens. */
export const mfaRecoveryCodes = sqliteTable(
	"mfa_recovery_codes",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		codeHash: text("code_hash").notNull().unique(),
		usedAt: timestamp("used_at"),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [index("mfa_recovery_codes_user_idx").on(t.userId)],
);

/**
 * A password that checked out but still needs a second factor. The challenge
 * token stands in for the password on the follow-up request, so the password
 * is never held client-side between the two steps.
 */
export const loginChallenges = sqliteTable("login_challenges", {
	id: text("id").primaryKey(),
	userId: text("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	tokenHash: text("token_hash").notNull().unique(),
	expiresAt: timestamp("expires_at").notNull(),
	createdAt: timestamp("created_at")
		.notNull()
		.$defaultFn(() => new Date()),
}, (t) => [index("login_challenges_user_idx").on(t.userId)]);

/**
 * A WebAuthn credential. The credential id is public, so it is stored in full
 * for backup and display; lookups go through its SHA-256 hash, which stays
 * within MySQL's indexed-text limit. Key material is stored as base64url text
 * so backups remain portable across all three dialects.
 */
export const passkeyCredentials = sqliteTable(
	"passkey_credentials",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		credentialId: text("credential_id").notNull(),
		credentialHash: text("credential_hash").notNull().unique(),
		publicKey: text("public_key").notNull(),
		counter: integer("counter").notNull().default(0),
		transports: text("transports"),
		deviceType: text("device_type").notNull(),
		backedUp: bool("backed_up").notNull().default(false),
		/** Authenticator model identifier, used only to suggest a friendly default name. */
		aaguid: text("aaguid"),
		/** Empty means "show the provider or a dated default"; the user can rename it. */
		name: text("name").notNull(),
		lastUsedAt: timestamp("last_used_at"),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [index("passkey_credentials_user_idx").on(t.userId)],
);

/**
 * Server-side WebAuthn ceremony state. Every row is single-use and bound to a
 * browser cookie, session, login challenge, or enrollment grant.
 */
export const webauthnChallenges = sqliteTable(
	"webauthn_challenges",
	{
		id: text("id").primaryKey(),
		ceremonyHash: text("ceremony_hash").notNull().unique(),
		challenge: text("challenge").notNull(),
		purpose: text("purpose", { enum: ["login", "mfa", "register", "step_up", "check", "enroll", "recovery"] }).notNull(),
		userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
		bindingHash: text("binding_hash").notNull(),
		expiresAt: timestamp("expires_at").notNull(),
		usedAt: timestamp("used_at"),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [index("webauthn_challenges_user_idx").on(t.userId), index("webauthn_challenges_expires_idx").on(t.expiresAt)],
);

/**
 * A short-lived, single-use permission to enrol a passkey. Created for the
 * first-run passkey account, a recovery-code flow, or an administrator who
 * sends a recovery link. Never a session: it may only reach enrolment routes.
 */
export const passkeyEnrollmentGrants = sqliteTable(
	"passkey_enrollment_grants",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		tokenHash: text("token_hash").notNull().unique(),
		kind: text("kind", { enum: ["setup", "recovery", "admin"] }).notNull(),
		createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
		expiresAt: timestamp("expires_at").notNull(),
		usedAt: timestamp("used_at"),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [index("passkey_enrollment_grants_user_idx").on(t.userId)],
);

/**
 * Proof that the current session re-authenticated recently, for one sensitive
 * security change. Bound to the session token hash and consumed once.
 */
export const authStepUps = sqliteTable(
	"auth_step_ups",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		sessionHash: text("session_hash").notNull(),
		tokenHash: text("token_hash").notNull().unique(),
		/** The exact action and, for administrator actions, the account it may affect. */
		purpose: text("purpose").notNull(),
		targetUserId: text("target_user_id"),
		/** The target account's security_version at the time the grant was issued. */
		securityVersion: integer("security_version").notNull().default(0),
		/** The acting account's security_version at the time the grant was issued. */
		actorSecurityVersion: integer("actor_security_version").notNull().default(0),
		expiresAt: timestamp("expires_at").notNull(),
		usedAt: timestamp("used_at"),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [index("auth_step_ups_user_idx").on(t.userId)],
);

export const auditLogs = sqliteTable(
	"audit_logs",
	{
		id: text("id").primaryKey(),
		actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "set null" }),
		targetUserId: text("target_user_id").references(() => users.id, { onDelete: "set null" }),
		mailboxId: text("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
		messageId: text("message_id").references(() => messages.id, { onDelete: "set null" }),
		action: text("action").notNull(),
		metadata: text("metadata"),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		index("audit_logs_actor_idx").on(t.actorUserId),
		index("audit_logs_mailbox_idx").on(t.mailboxId),
		index("audit_logs_created_idx").on(t.createdAt),
		index("audit_logs_message_id_idx").on(t.messageId),
		index("audit_logs_target_user_idx").on(t.targetUserId),
	],
);

export const backupSettings = sqliteTable("backup_settings", {
	id: text("id").primaryKey(),
	enabled: bool("enabled").notNull().default(true),
	scheduleType: text("schedule_type", { enum: ["daily", "weekly", "monthly"] })
		.notNull()
		.default("daily"),
	scheduleValue: integer("schedule_value"),
	retentionEnabled: bool("retention_enabled").notNull().default(false),
	retentionDays: integer("retention_days").notNull().default(30),
	excludedTableGroups: text("excluded_table_groups").notNull().default("[]"),
	updatedAt: timestamp("updated_at")
		.notNull()
		.$defaultFn(() => new Date()),
});

export const appSettings = sqliteTable("app_settings", {
	id: text("id").primaryKey(),
	appName: text("app_name").notNull().default("Mailflare"),
	outboundAttachmentMaxMb: integer("outbound_attachment_max_mb").notNull().default(25),
	/** Superseded by storageQuotaBytes, which migration copied it into; no longer read. */
	driveStorageLimitBytes: integer("drive_storage_limit_bytes"),
	/** Default per-user storage quota (mail and Drive) in bytes; null means unlimited. */
	storageQuotaBytes: integer("storage_quota_bytes"),
	/** Set once every stored message has a raw_size, so the backfill stops scanning. */
	rawSizeBackfilledAt: timestamp("raw_size_backfilled_at"),
	resendApiKey: text("resend_api_key"),
	/** JSON: AWS access key, secret and region (see src/lib/aws/config.ts). */
	awsConfig: text("aws_config"),
	/** JSON: the shared SES inbound resources Mailflare created (bucket, topic, rule set, webhook token). */
	sesReceiving: text("ses_receiving"),
	resendWebhookId: text("resend_webhook_id"),
	resendWebhookSecret: text("resend_webhook_secret"),
	iconKey: text("icon_key"),
	agentEnabled: bool("agent_enabled").notNull().default(true),
	agentProvider: text("agent_provider", { enum: ["cloudflare", "compatible"] }),
	agentPreset: text("agent_preset", { enum: ["openai", "anthropic", "openrouter", "groq", "custom"] }),
	agentBaseUrl: text("agent_base_url"),
	agentApiKey: text("agent_api_key"),
	agentModel: text("agent_model"),
	agentModelRates: text("agent_model_rates"),
	/** Spam analysis lookups; the SPAMHAUS_DQS_KEY and ABUSECH_AUTH_KEY env vars apply when these are null. */
	spamhausDqsKey: text("spamhaus_dqs_key"),
	abusechAuthKey: text("abusech_auth_key"),
	spamDomainAgeCheck: bool("spam_domain_age_check").notNull().default(true),
	/** JSON: brands the administrator added for display-name impersonation checks (see src/lib/spam/settings.ts). */
	spamBrands: text("spam_brands"),
	/**
	 * CraftGenie fork (P1 item 6): set while automatic sending protection has paused the
	 * instance (see src/lib/send-limits). Null means sending is not paused. A single
	 * directly addressed row, so the send path does not scan the audit log to find it.
	 */
	sendPausedAt: timestamp("send_paused_at"),
	sendPauseReason: text("send_pause_reason"),
	updatedAt: timestamp("updated_at")
		.notNull()
		.$defaultFn(() => new Date()),
});

export const licenseSettings = sqliteTable("license_settings", {
	id: text("id").primaryKey(),
	instanceId: text("instance_id").notNull().unique(),
	instanceUrl: text("instance_url"),
	licenseKeyHash: text("license_key_hash"),
	plan: text("plan", { enum: ["community", "pro", "team"] }).notNull().default("community"),
	state: text("state", { enum: ["inactive", "active", "invalid", "expired", "deactivated"] })
		.notNull()
		.default("inactive"),
	features: text("features").notNull().default("[]"),
	// Account seats from Paymug's seatLimit; null is unlimited. Rows predating seats keep one.
	seatLimit: integer("seat_limit").default(1),
	activatedAt: timestamp("activated_at"),
	validatedAt: timestamp("validated_at"),
	updatedAt: timestamp("updated_at")
		.notNull()
		.$defaultFn(() => new Date()),
});

export const backups = sqliteTable(
	"backups",
	{
		id: text("id").primaryKey(),
		status: text("status", { enum: ["queued", "running", "completed", "failed"] })
			.notNull()
			.default("queued"),
		trigger: text("trigger", { enum: ["manual", "scheduled"] }).notNull(),
		r2Key: text("r2_key"),
		filename: text("filename"),
		size: integer("size"),
		error: text("error"),
		createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
		createdAt: timestamp("created_at")
			.notNull()
			.$defaultFn(() => new Date()),
		startedAt: timestamp("started_at"),
		completedAt: timestamp("completed_at"),
	},
	(t) => [
		index("backups_created_idx").on(t.createdAt),
		index("backups_status_idx").on(t.status),
		index("backups_created_by_idx").on(t.createdByUserId),
	],
);

export const mailboxAgentSettings = sqliteTable("mailbox_agent_settings", {
	mailboxId: text("mailbox_id").primaryKey().references(() => mailboxes.id, { onDelete: "cascade" }),
	enabled: bool("enabled").notNull().default(false),
	modelId: text("model_id"),
	autoDraftEnabled: bool("auto_draft_enabled").notNull().default(false),
	reviewerUserId: text("reviewer_user_id").references(() => users.id, { onDelete: "set null" }),
	instructions: text("instructions").notNull().default(""),
	dailyLimit: integer("daily_limit").notNull().default(25),
	updatedAt: timestamp("updated_at").notNull().$defaultFn(() => new Date()),
}, (t) => [index("mailbox_agent_settings_reviewer_idx").on(t.reviewerUserId)]);

export const aiUsage = sqliteTable("ai_usage", {
	id: text("id").primaryKey(),
	createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
	provider: text("provider").notNull(),
	model: text("model").notNull(),
	source: text("source").notNull(),
	inputTokens: integer("input_tokens"),
	outputTokens: integer("output_tokens"),
	costUsdMicros: integer("cost_usd_micros"),
}, (t) => [index("ai_usage_created_idx").on(t.createdAt)]);

export const agentConversations = sqliteTable("agent_conversations", {
	id: text("id").primaryKey(),
	userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	mailboxId: text("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
	title: text("title").notNull().default("New conversation"),
	createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
	updatedAt: timestamp("updated_at").notNull().$defaultFn(() => new Date()),
}, (t) => [
	index("agent_conversations_owner_idx").on(t.userId, t.mailboxId, t.updatedAt),
	index("agent_conversations_mailbox_idx").on(t.mailboxId),
]);

export const agentChatMessages = sqliteTable("agent_chat_messages", {
	id: text("id").primaryKey(),
	conversationId: text("conversation_id").notNull().references(() => agentConversations.id, { onDelete: "cascade" }),
	role: text("role", { enum: ["user", "assistant", "tool"] }).notNull(),
	content: text("content").notNull(),
	toolName: text("tool_name"),
	createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
}, (t) => [index("agent_chat_messages_conversation_idx").on(t.conversationId, t.createdAt)]);

export const agentJobs = sqliteTable("agent_jobs", {
	id: text("id").primaryKey(),
	mailboxId: text("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
	sourceMessageId: text("source_message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
	reviewerUserId: text("reviewer_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	status: text("status", { enum: ["pending", "running", "completed", "skipped", "failed"] }).notNull().default("pending"),
	attempts: integer("attempts").notNull().default(0),
	nextAttemptAt: timestamp("next_attempt_at").notNull().$defaultFn(() => new Date()),
	leaseUntil: timestamp("lease_until"),
	draftId: text("draft_id").references(() => messages.id, { onDelete: "set null" }),
	reason: text("reason"),
	createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
}, (t) => [
	uniqueIndex("agent_jobs_source_idx").on(t.mailboxId, t.sourceMessageId),
	index("agent_jobs_due_idx").on(t.status, t.nextAttemptAt),
	index("agent_jobs_source_message_idx").on(t.sourceMessageId),
	index("agent_jobs_draft_idx").on(t.draftId),
	index("agent_jobs_reviewer_idx").on(t.reviewerUserId),
]);

export const agentDraftMetadata = sqliteTable("agent_draft_metadata", {
	draftId: text("draft_id").primaryKey().references(() => messages.id, { onDelete: "cascade" }),
	mailboxId: text("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
	origin: text("origin", { enum: ["chat", "auto", "mcp"] }).notNull(),
	sourceMessageId: text("source_message_id").references(() => messages.id, { onDelete: "set null" }),
	revision: integer("revision").notNull().default(1),
	humanEditedAt: timestamp("human_edited_at"),
	scheduledAt: timestamp("scheduled_at"),
	createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
}, (t) => [
	index("agent_draft_meta_source_msg_idx").on(t.sourceMessageId),
	index("agent_draft_metadata_mailbox_idx").on(t.mailboxId),
]);

export const agentSendApprovals = sqliteTable("agent_send_approvals", {
	id: text("id").primaryKey(),
	draftId: text("draft_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
	mailboxId: text("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
	userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	requestKeyId: text("request_key_id").references(() => apiKeys.id, { onDelete: "set null" }),
	revision: integer("revision").notNull(),
	payloadHash: text("payload_hash").notNull(),
	status: text("status", { enum: ["pending", "claimed", "sent", "unknown", "expired", "cancelled"] }).notNull().default("pending"),
	claimedAt: timestamp("claimed_at"),
	messageId: text("message_id"),
	expiresAt: timestamp("expires_at").notNull(),
	createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
}, (t) => [
	index("agent_send_approvals_user_idx").on(t.userId, t.status),
	uniqueIndex("agent_send_approvals_delivery_idx").on(t.draftId).where(sql`status IN ('claimed', 'sent', 'unknown')`),
	index("agent_send_approvals_request_key_idx").on(t.requestKeyId),
	index("agent_send_approvals_mailbox_idx").on(t.mailboxId),
	index("agent_send_approvals_draft_idx").on(t.draftId),
]);

export const mcpKeyMailboxes = sqliteTable("mcp_key_mailboxes", {
	keyId: text("key_id").notNull().references(() => apiKeys.id, { onDelete: "cascade" }),
	mailboxId: text("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
}, (t) => [
	uniqueIndex("mcp_key_mailbox_idx").on(t.keyId, t.mailboxId),
	index("mcp_key_mailboxes_mailbox_idx").on(t.mailboxId),
]);

export const driveItems = sqliteTable("drive_items", {
	id: text("id").primaryKey(),
	ownerId: text("owner_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	parentId: text("parent_id"),
	kind: text("kind", { enum: ["file", "folder"] }).notNull(),
	name: text("name").notNull(),
	r2Key: text("r2_key"),
	size: integer("size").notNull().default(0),
	contentType: text("content_type").notNull().default("application/octet-stream"),
	// Set while a multipart upload is in flight; such rows stay hidden until the upload completes.
	uploadId: text("upload_id"),
	uploadPartSize: integer("upload_part_size"),
	uploadFingerprint: text("upload_fingerprint"),
	linkToken: text("link_token"),
	trashedAt: timestamp("trashed_at"),
	createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
	updatedAt: timestamp("updated_at").notNull().$defaultFn(() => new Date()),
}, (t) => [
	index("drive_items_owner_parent_idx").on(t.ownerId, t.parentId),
	uniqueIndex("drive_items_link_token_idx").on(t.linkToken),
]);

export const driveUploadParts = sqliteTable("drive_upload_parts", {
	itemId: text("item_id").notNull().references(() => driveItems.id, { onDelete: "cascade" }),
	partNumber: integer("part_number").notNull(),
	etag: text("etag").notNull(),
}, (t) => [uniqueIndex("drive_upload_parts_idx").on(t.itemId, t.partNumber)]);

export const driveShares = sqliteTable("drive_shares", {
	id: text("id").primaryKey(),
	itemId: text("item_id").notNull().references(() => driveItems.id, { onDelete: "cascade" }),
	userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	role: text("role", { enum: ["view", "edit"] }).notNull().default("view"),
	createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
}, (t) => [
	uniqueIndex("drive_shares_item_user_idx").on(t.itemId, t.userId),
	index("drive_shares_user_idx").on(t.userId),
]);

export const importJobs = sqliteTable("import_jobs", {
	id: text("id").primaryKey(),
	userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	mailboxId: text("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
	kind: text("kind", { enum: ["file", "imap"] }).notNull(),
	label: text("label").notNull(),
	status: text("status", { enum: ["queued", "running", "completed", "failed", "cancelled"] }).notNull().default("queued"),
	// Messages known to be part of the job; for IMAP it grows as each source folder is counted.
	total: integer("total").notNull().default(0),
	processed: integer("processed").notNull().default(0),
	imported: integer("imported").notNull().default(0),
	skipped: integer("skipped").notNull().default(0),
	// What to import (JSON, never credentials) and where the next queue message resumes (JSON).
	spec: text("spec").notNull(),
	cursor: text("cursor").notNull().default("{}"),
	// Up to a handful of per-message error strings (JSON array); errorCount is the true total.
	errors: text("errors").notNull().default("[]"),
	errorCount: integer("error_count").notNull().default(0),
	error: text("error"),
	createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
	startedAt: timestamp("started_at"),
	updatedAt: timestamp("updated_at").notNull().$defaultFn(() => new Date()),
	finishedAt: timestamp("finished_at"),
}, (t) => [index("import_jobs_user_idx").on(t.userId, t.createdAt), index("import_jobs_status_idx").on(t.status, t.updatedAt)]);

/**
 * "Apply to existing mail" runs of a mailbox rule (CraftGenie fork, #6): one row per run,
 * processed in chunks from the outbound queue like import jobs. Transient, so not backed up.
 */
export const ruleJobs = sqliteTable("rule_jobs", {
	id: text("id").primaryKey(),
	userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	mailboxId: text("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
	ruleId: text("rule_id").notNull().references(() => routingRules.id, { onDelete: "cascade" }),
	status: text("status", { enum: ["queued", "running", "completed", "failed", "cancelled"] }).notNull().default("queued"),
	// Matches counted when the run was requested; processed and changed grow as chunks run.
	total: integer("total").notNull().default(0),
	processed: integer("processed").notNull().default(0),
	changed: integer("changed").notNull().default(0),
	// The last message id scanned; the next chunk resumes after it.
	cursor: text("cursor"),
	// The rule as it was when the run started (CraftGenie fork, #7): every chunk applies this, so
	// editing the rule during a run never changes what the approved run does. Null on older runs.
	ruleSnapshot: text("rule_snapshot"),
	error: text("error"),
	createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
	updatedAt: timestamp("updated_at").notNull().$defaultFn(() => new Date()),
	finishedAt: timestamp("finished_at"),
}, (t) => [index("rule_jobs_rule_idx").on(t.ruleId, t.createdAt), index("rule_jobs_status_idx").on(t.status, t.updatedAt)]);

/**
 * Changes an assistant or MCP key proposed to labels, folders and mailbox rules (CraftGenie fork,
 * #7), waiting for the signed-in user to approve them in the browser. `payload` is what runs on
 * approval; `summary` is the plain-language text the user approved. Transient, so not backed up.
 */
export const agentOrganizeRequests = sqliteTable("agent_organize_requests", {
	id: text("id").primaryKey(),
	userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	// Null for a change outside any mailbox, such as a booking page (#28).
	mailboxId: text("mailbox_id").references(() => mailboxes.id, { onDelete: "cascade" }),
	requestKeyId: text("request_key_id").references(() => apiKeys.id, { onDelete: "set null" }),
	// "assistant" or "MCP key <name>", kept as text so the audit trail survives the key.
	actor: text("actor").notNull(),
	kind: text("kind").notNull(),
	targetId: text("target_id"),
	payload: text("payload").notNull(),
	summary: text("summary").notNull(),
	matchCount: integer("match_count"),
	status: text("status", { enum: ["pending", "processing", "approved", "rejected", "expired", "failed"] }).notNull().default("pending"),
	error: text("error"),
	expiresAt: timestamp("expires_at").notNull(),
	decidedAt: timestamp("decided_at"),
	createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
}, (t) => [
	index("agent_organize_requests_user_idx").on(t.userId, t.status),
	index("agent_organize_requests_mailbox_idx").on(t.mailboxId),
	index("agent_organize_requests_key_idx").on(t.requestKeyId),
]);

/**
 * CraftGenie fork: access keys for the Amazon SES-style send API (`src/lib/ses-door/`). SigV4 needs the
 * secret itself to recompute signatures, so it is stored encrypted (AES-GCM, `src/lib/ses-door/crypto.ts`),
 * not hashed. One key sends from one mailbox, optionally only from some of its addresses.
 */
export const sesKeys = sqliteTable("ses_keys", {
	id: text("id").primaryKey(),
	userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	mailboxId: text("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
	name: text("name").notNull(),
	accessKeyId: text("access_key_id").notNull(),
	secretCiphertext: text("secret_ciphertext").notNull(),
	// JSON array of lowercase addresses; empty means every address of the mailbox.
	allowedFrom: text("allowed_from").notNull().default("[]"),
	createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
	lastUsedAt: timestamp("last_used_at"),
}, (t) => [
	uniqueIndex("ses_keys_access_key_idx").on(t.accessKeyId),
	index("ses_keys_user_idx").on(t.userId),
	index("ses_keys_mailbox_idx").on(t.mailboxId),
]);

/**
 * One row per signed send request of an SES key: counts the sending quota and rate, and makes a replayed
 * signature return the first answer instead of sending twice. Rows older than two days are pruned.
 */
export const sesKeySends = sqliteTable("ses_key_sends", {
	id: text("id").primaryKey(),
	// Kept (as null) when the key is revoked, so revoking a key never gives its sends back to the quota.
	keyId: text("key_id").references(() => sesKeys.id, { onDelete: "set null" }),
	userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	signature: text("signature").notNull(),
	// Null while the send is running; set once the message is handed to the send path.
	messageId: text("message_id"),
	createdAt: timestamp("created_at").notNull().$defaultFn(() => new Date()),
}, (t) => [
	uniqueIndex("ses_key_sends_signature_idx").on(t.signature),
	index("ses_key_sends_user_idx").on(t.userId, t.createdAt),
]);

export const schema = {
	users,
	domains,
	mailboxes,
	mailboxAliases,
	autoReplyDeliveries,
	mailboxAccess,
	contacts,
	folders,
	apiKeys,
	messages,
	messageCounts,
	labels,
	messageLabels,
	spamTokenStats,
	spamReputation,
	spamFeedback,
	messageAttachments,
	sharedAttachmentLinks,
	outboundJobs,
	emailTemplates,
	calendarEvents,
	bookingEvents,
	routingRules,
	webhooks,
	webhookDeliveries,
	sessions,
	pushSubscriptions,
	driveItems,
	driveUploadParts,
	driveShares,
	auditLogs,
	backupSettings,
	backups,
	appSettings,
	licenseSettings,
	mailboxAgentSettings,
	aiUsage,
	agentConversations,
	agentChatMessages,
	agentJobs,
	agentDraftMetadata,
	agentSendApprovals,
	mcpKeyMailboxes,
	importJobs,
	ruleJobs,
	agentOrganizeRequests,
	sesKeys,
	sesKeySends,
};
