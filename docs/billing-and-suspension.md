# Paid seats, billing quota and suspended mode

Three CraftGenie settings connect an instance to the billing plan (see `FORK.md`). They are read from the environment (`process.env`, which both runtimes populate), so they take effect on restart and need no database migration.

## Paid seats: `CG_ACCOUNT_SEATS`

`CG_ACCOUNT_SEATS=<n>` is the most enabled accounts the instance may have. It reuses Mailflare's own seat check (`src/lib/licenses/seats.ts`), so:

- creating an account, restoring a deleted account, or enabling a disabled account past the limit is refused;
- **disabled accounts do not count**; the count is `users.disabled = false`;
- **shared mailboxes add no seat**: Mailflare's seat check counts accounts, not mailboxes, and this fork keeps that rule;
- unset (or not a whole number, or negative) keeps today's behaviour, the licence's own seat limit, which `CG_ALL_FEATURES=true` leaves unlimited.

The refusal is the same over the admin UI and the admin API:

```json
{ "error": "All paid seats are in use. Add a seat in billing.", "code": "account_seats_full" }
```

The UI translates it (Bulgarian: „Всички платени места са заети. Добавете място в раздела за плащания.“). Admin > Accounts shows the enabled/limit count and disables **New** when no seat is free.

## Billing quota: `CG_USER_QUOTA_GB`

`CG_USER_QUOTA_GB=<n>` is the per-user storage quota the plan sells, 10 or 30 GB. It feeds the existing per-user quota (`src/lib/quota/`, [Storage quota](storage-quota.md)) as the installation default:

1. an account's own override wins;
2. a default stored on Admin > General wins;
3. `CG_USER_QUOTA_GB` wins over the older `CG_DEFAULT_STORAGE_QUOTA_GB`;
4. with neither set, an empty default is unlimited, as before.

Unset or invalid values are ignored.

## Suspended mode: `CG_SUSPENDED=on`

`CG_SUSPENDED=on` pauses an instance whose invoice is unpaid or whose account is suspended. Exact value `on` (case-insensitive, trimmed); anything else is normal.

| Surface | While suspended |
| --- | --- |
| Receiving and storing mail | **Always continues.** SMTP, Cloudflare Email Routing, Resend and SES intake are untouched, and nothing is bounced or dropped because of the pause. |
| Web app sign-in | Refused with the notice, except for the **primary admin** (the instance admin), who signs in and lands on `/billing`. Existing sessions keep reading their mail; sending is blocked. |
| JMAP (`/jmap/*`) | Every request answers HTTP 403 with the notice. |
| SES door (`/ses`, `CG_SES_HOSTNAMES`) | Every request answers `AccessDeniedException` (403) with the notice. |
| API keys (`/api/v1/*`, mobile device keys, MCP keys) | Refused (401). The one exception is an admin key with `billing:read`, which keeps reading the usage endpoint below. |
| Sending | Blocked at `sendEmail` and at the provider choke point, so composer mail, the API, the SES door, scheduled sends, password-reset mail and the unsubscribe reply all stop. |
| Every page | A banner shows: „This mail account is paused because of an unpaid invoice. Incoming mail is kept. Pay to restore.“ (Bulgarian: „Вашият пощенски акаунт е спрян заради неплатена фактура. Входящата поща се запазва. Платете, за да го възстановите.“) |

Turning `CG_SUSPENDED` off restores sign-in, JMAP, API keys and sending with **no data change**: nothing is deleted, and mail received during the pause is in the mailboxes. A composer send during the pause is refused before it is stored; a scheduled send already in the queue is recorded as failed, like any other failed send, and can be repeated.

The notice is also on the login page, because the root layout renders the banner for every route.

## Billing usage endpoint

`GET /api/v1/billing/usage` is read-only and authenticates with an **admin API key** carrying the new `billing:read` scope (Admin > API keys). It keeps answering while suspended. It returns:

```json
{
  "suspended": true,
  "seats": { "limit": 3, "used": 2 },
  "accounts": [
    { "id": "usr_…", "email": "ana@example.com", "name": "Ana", "mailBytes": 1200, "driveBytes": 300, "totalBytes": 1500 }
  ]
}
```

- `accounts` lists enabled, non-deleted accounts: the billable seats. Disabled accounts are not listed and not counted.
- `seats.limit` is `CG_ACCOUNT_SEATS` or the licence's limit; `null` is unlimited.
- Storage comes from the `storage_usage` counter (the stored counter from the storage-usage change, `docs/storage-quota.md`), so the endpoint is O(accounts), not O(messages). The counter is kept by the same triggers as the per-user quota, and a nightly recount repairs drift.
