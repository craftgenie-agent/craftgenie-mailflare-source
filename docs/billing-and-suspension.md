# Paid seats, billing quota, sending limits and suspended mode

Several CraftGenie settings connect an instance to the billing plan and to the self-service platform (see `FORK.md`). They are read from the environment (`process.env`, which both runtimes populate), so they take effect on restart and need no database migration.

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
- `sendLimits` is the P1 item 6 sending state: `paused` and its `reason`, today's sends for the installation and the first account, the deliverability window (`sent`, `bounces`, `complaints`) and the configured limits.

## Sending limits and automatic pause

The self-service platform sets these per instance from the environment, so a trial and a paid plan differ without a migration:

| Variable | Default | Meaning |
| --- | --- | --- |
| `CG_SEND_DAILY_COMPANY` | unlimited | Messages the whole installation may send per UTC day (trial 50, paid 300, larger 2000) |
| `CG_SEND_DAILY_USER` | unlimited | Messages one account may send per UTC day (trial 50, paid 100) |
| `CG_SEND_BOUNCE_PAUSE_PERCENT` | `5` | Pause at this bounce percentage over the window |
| `CG_SEND_COMPLAINT_PAUSE_PERCENT` | `0.1` | Pause at this complaint percentage over the window |
| `CG_SEND_RATE_WINDOW_HOURS` | `24` | How far back the rates look |
| `CG_SEND_MIN_SAMPLE` | `20` | Sends needed before a rate can pause the instance |
| `CG_SEND_PAUSE` | automatic | `on` pauses now; `off` is the operator's unpause |

`sendEmail` and `deliverEmail` refuse a send that would pass the day's allowance, so a scheduled send that crosses it fails with the reason instead of leaving the queue. A permanent provider refusal is recorded as `email.bounce`; throttling, an outage or a network failure is not, so a brief provider incident cannot latch the pause. Asynchronous provider bounces and complaints enter through `recordDeliveryEvent` in `src/lib/send-limits/service.ts`; the provider notification subscription (SES event destination, Resend webhook) is the platform's wiring and is not part of this change. When a rate crosses its threshold, the single `app_settings` row gets `send_paused_at` and the reason, and sending stops; incoming mail is unaffected. Every page shows a red notice, and the primary admin can resume from it (`POST /api/admin/send-limits`), which clears those two fields so automatic protection returns afterwards. While `CG_SEND_PAUSE=on` forces a manual pause the notice says the operator paused it, and the Resume control is not offered: only changing the environment setting ends that pause.

The counts reuse the `audit_logs` table (`email.send`, `email.bounce`, `email.complaint`), which has a `created_at` index, so a rate lookup only reads the window. `email.send` is the existing audit row `deliverEmail` writes on every accepted send. The pause latch is two nullable `app_settings` columns added by migration `0098_send_pause`, `0023_send_pause` (PostgreSQL) and `0022_send_pause` (MySQL); the send path reads one primary-key row, never the audit history.
