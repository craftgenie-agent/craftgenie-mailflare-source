# Storage quota

Each account has one storage quota covering its mail and its Drive files (a CraftGenie addition; see `FORK.md`).

## What counts

Per account:

- **Mail in every mailbox the account owns**, shared mailboxes included. The quota counts what is stored, and each message is stored once:
  - **Received and imported mail** (and JMAP `Email/import` drafts) counts its **message size**: the size of its original MIME (`messages.raw_size`), the size Gmail, IMAP (`RFC822.SIZE`) and an `.eml` download show. Its attachments are kept only inside that original, so a message with a 5 MB attachment counts and stores about 6.8 MB (base64 makes attachments about 37% larger in mail).
  - **Composer drafts and sent copies** have no original MIME: they count their text and HTML bodies at their byte length plus their attachments, each stored as its own object.
  - **An imported draft edited in the composer** counts its original plus the files added to it since.
  - Precisely, each message counts the larger of its original's size and its bodies, plus the attachments that have their own object (`message_attachments.r2_key`). A message whose original the backfill found missing (0), or has not sized yet, counts its bodies.
  - Trash and Spam count until they are emptied or purged. Messages whose mailbox was deleted count against the account that received them.
- **Drive files** the account owns. Saving a received attachment to Drive makes a Drive copy, which counts as Drive.

Usage is computed when it is needed, so deleting mail, emptying Trash or deleting Drive files frees space at once.

### Attachments are stored once

Until 2026-11-27 every received or imported attachment was stored twice in object storage: inside the original MIME and extracted as its own object. Since then the original is the only copy (CraftGenie fork, `src/lib/email/mime-parts.ts`, `attachment-content.ts`):

- At delivery or import each attachment gets a row in `message_attachments` (name, type, size, disposition, Content-ID, Drive trash state) with `r2_key` null and `raw_part`, its index in the parsed message. Where the part's bytes in the original decode to exactly what the parser extracted, `raw_offset`, `raw_length` and `raw_encoding` say where it is.
- Reading an attachment (download, preview, Drive, zip, shared link, JMAP blob, forward, send, Save to Drive, the assistant's tools) is a ranged GET of that part of the original, decoded while it streams; a `Range` request decodes only up to its end. A part that could not be placed exactly (for example quoted-printable text the parser converts from Latin-1) is read by parsing the original again, which needs the whole message in memory but stores nothing extra.
- The original stays byte-exact, so the original download, export, import and JMAP blobs are unchanged.
- Deleting the message deletes the original and with it every attachment. Deleting one such attachment in Drive removes its row; its bytes leave storage with the message.
- Forwarding copies the file onto the draft as its own object, and a sent copy stores its attachments as its own objects (it keeps no original MIME). Saving to Drive makes a Drive copy that outlives the message.

Effect: a mailbox full of received mail stores its quota, not up to about 1.7 times it (measured on test mail before this change: stored bytes / message size = 1.69).

Usage is kept in `storage_usage`, one row per account (`mail_bytes`, `drive_bytes`). Database triggers on `messages`, `message_attachments` and `drive_items` update it in the same statement that changes stored bytes, with an atomic `used = used + n`, so concurrent inserts never lose an update. The quota check is one indexed read. `message_storage` keeps the bytes each message stores outside its original MIME (its attachments that have their own object), so deleting the message reads the row back and gives exactly those bytes back. Neither table is a column on `messages`: that would fire the JMAP change log and make every delivery look updated twice.

`runStorageRecount` compares every counter with the authoritative sum (the query described under Cost), logs each difference and repairs it. It runs nightly with the 02:00 UTC cron (and the Node scheduler) and on demand over `POST /api/admin/storage-recount`. A change to what counts (a new column in the sum) therefore needs the triggers and this job updated together; deploying the change without a recount leaves existing counters at the old definition until the next nightly run.

## Setting it

- **Default:** Admin > General > **Storage quota per user** (GB), or unlimited. Stored in `app_settings.storage_quota_bytes`; null is unlimited. It replaces the older Drive-only limit, and the migration copies an existing Drive limit into it. When no default is stored, `CG_USER_QUOTA_GB` (the size the billing plan sells per user, 10 or 30 GB) wins, then `CG_DEFAULT_STORAGE_QUOTA_GB=20` (`deploy/craftgenie/.env.example`). With either set, clearing the field on Admin > General falls back to it rather than to unlimited. See [Paid seats, billing quota and suspended mode](billing-and-suspension.md).
- **Per account:** Admin > Accounts > (account) > **Storage**: the installation default, unlimited, or a custom size. Only the primary admin can change it. Over the admin API: `PATCH /api/v1/accounts/[id]` with `storageQuotaBytes` (bytes, `null` for unlimited, `"default"` to follow the default); `GET /api/v1/accounts/[id]` returns `storageQuotaBytes` and `storage` (usage).
- Users see their usage (mail, Drive, total, quota) under Settings > **Storage**.

## What happens as it fills

| Usage | Effect |
| --- | --- |
| 80% and 95% | A dashboard banner (live), and one email per crossing from the warning sweep. Falling below re-arms it. |
| 100% | Inbound mail is **refused with a bounce** (below), immediately. Drive uploads and saving attachments to Drive are refused. Sending still works, so the user can reach the admin. The user and the primary admin get one email from the warning sweep. |

Notices go to the account's recovery email when set, else to its own address (which refuses mail at 100%).

**Enforcement is live, warnings come from a sweep.** The checks that refuse mail, uploads and imports compute usage at that moment. The emails come from one scheduled sweep (`runStorageWarningSweep`: every minute self-hosted, every five minutes on Workers). It computes each account's level, sends one email per upward crossing and re-arms a level that dropped. Every way storage changes is therefore covered, including deletions, sending and paths added upstream later, with no hook in them, but **a warning can lag by up to one sweep interval**. Changing an account's quota updates its level at once; a change of the default takes effect at the next sweep. Overlapping sweeps are safe: a level is only changed if it still holds the value the sweep read.

### How inbound mail is refused at 100%

Mail is never accepted and then dropped:

- **SMTP listener** (self-hosted): `552 5.2.2 Mailbox full` at `RCPT TO`, before the message is sent, so the sender's server returns a bounce. Other recipients of the same message are accepted. The check resolves the recipient's mailbox owner the way routing does; a mailbox rule that would forward the message is not consulted at that point, so a full mailbox refuses mail even if such a rule exists.
- **Cloudflare Email Routing** (Worker `email` handler) and the **relay Worker** (`/api/inbound`): `setReject("Mailbox full")`.
- **Resend and Amazon SES:** the provider has already accepted the message when Mailflare sees it, and a bounce is no longer possible. The message is **stored anyway, above the quota**, the account is marked as full, and the primary admin is emailed. Losing mail silently would be worse than going over.

If the quota cannot be checked (a database error), mail is accepted rather than refused.

### Imports

IMAP and file imports stop with a job error once the owner is full; the check runs before each chunk, so an import can end up to one chunk (at most 50 messages) past the quota. Free up space and resume the job. An upload whose account is already full is refused with HTTP 403.

## The `raw_size` backfill

Messages stored before this feature have no `raw_size`. The scheduled job (Worker cron every five minutes, Node scheduler every minute) fills it from the size of each stored object (`BUCKET.head`), up to 2,000 messages per run, and marks `app_settings.raw_size_backfilled_at` once nothing is left, after which it stops scanning. It is resumable: each update is written as it goes, and the next run continues with the messages still missing a size. A missing object is recorded as 0. Each backfilled message fires the `messages` triggers once, so JMAP clients see older messages as updated once.

Drafts and sent copies written by the composer have no stored original MIME, so only their bodies and attachments count. Until the backfill reaches a message, it counts its bodies (and any attachments with their own object), so older mail is never counted as empty.

Restoring a backup made before this feature carries its Drive limit over into the storage quota, as the migration did.

## Cost

The checks that refuse mail, uploads and imports read the counter: one row by primary key, O(1) whatever the mailbox holds. That replaced a live sum that grew without bound (a full PostgreSQL core at 82,000 messages, intake down from 8.7 to 4.1 messages a second).

The recount job is the only path that still reads the whole account; it runs nightly, in pages, and only for accounts that exist. Historically that sum was measured with the real code on PostgreSQL 17 (Docker, local disk), 300,000 messages in total, 30 runs each:

| Account | Median | p95 |
| --- | --- | --- |
| 100,000 messages, 20,000 attachments, 500 Drive files | 33 ms | 43 ms |
| 200,000 messages | 37 ms | 40 ms |
| 1 message | 2 ms | 13 ms |

Those numbers were measured before the 2026-11-27 change that stopped counting attachments twice, and they are why the counter was added: the sum is linear in the account's mail, and production was already spending a core on it at 82,000 messages. The recount keeps the same query for correctness, not for the request path. The warning sweep over all accounts of the same database (24 accounts, 340,002 messages) took 259 ms median with the live sum; it now reads counters instead.
