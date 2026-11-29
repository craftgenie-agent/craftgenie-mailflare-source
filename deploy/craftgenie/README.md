# CraftGenie Mail install profile

One CraftGenie Mail instance as code: Mailflare built from this repository, PostgreSQL 17, and Mailpit for development. Every setting is in [`.env.example`](.env.example); secrets go only in `.env`, which Git ignores.

| Service | What | Published on (defaults, all on `127.0.0.1`) |
|---|---|---|
| `mailflare` | The app (web, JMAP, SMTP listener, queues, backups), image built from `../..` | `3000` HTTP, `2525` SMTP |
| `db` | PostgreSQL 17, volume `postgres-data` | not published |
| `mailpit` | Catches outbound mail; profile `dev` only | `8025` web UI |

The two CraftGenie switches are on in `.env.example`:

- `CG_ALL_FEATURES=true`: every licence feature without a licence.
- `CG_BRANDING=craftgenie`: the app is called **CraftGenie Mail** and shows the CraftGenie icon (titles, setup and login, sidebar, manifest, favicon, system mail), from [`craftgenie/branding/`](../../craftgenie/branding/). These are defaults: an admin can set the installation's own name and icon on **Admin → Branding**, and those win.

The billing settings are empty in `.env.example`: `CG_ACCOUNT_SEATS` (paid seats), `CG_USER_QUOTA_GB` (10 or 30 GB per user) and `CG_SUSPENDED=on` (pause a past-due instance). See [Paid seats, billing quota and suspended mode](../../docs/billing-and-suspension.md).

## Start it locally

From this directory:

```sh
cp .env.example .env
sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 24)/" .env
docker compose --profile dev up -d --build
docker compose ps   # wait for mailflare to be healthy (about a minute after the build)
```

Open <http://localhost:3000>. Setup asks for the first admin account and the first domain. Mail the app sends (password resets, invitations, your own outgoing mail) lands in Mailpit at <http://localhost:8025>. Mail to the instance goes to the SMTP listener on `localhost:2525`:

```sh
swaks --server localhost:2525 --to you@your-domain.example --from someone@example.org
```

Several instances on one machine need their own project name and ports, for example `COMPOSE_PROJECT_NAME=cg-mail-2`, `PUBLISH_HTTP_PORT=3200`, `PUBLISH_SMTP_PORT=2625`, `PUBLISH_MAILPIT_PORT=8125` and `APP_URL=http://localhost:3200` in that copy's `.env`.

Stop it with `docker compose --profile dev down`; add `-v` to delete the database and mail too.

> **Do not choose "skip DNS" during setup.** On an install without Cloudflare credentials, a domain whose DNS step was skipped stays pending: the SMTP listener still accepts mail for it, and routing then drops that mail silently. Complete the DNS step (the page lists the records to set by hand) even locally.

## What changes for a hosted customer instance

- **One project per customer**: its own directory or `COMPOSE_PROJECT_NAME`, `.env`, volumes and ports.
- **No Mailpit**: start without `--profile dev` and set `SMTP_URL` to a real relay (`smtps://user:password@host:465`).
- **Public URL**: put a TLS reverse proxy in front of `PUBLISH_HTTP_PORT` (it must forward WebSocket upgrades for `/api/realtime`), set `APP_URL=https://mail.customer.example`, and set `TRUST_PROXY=1`. The proxy must append the client's address to `X-Forwarded-For` and be the only way to reach the HTTP port (keep `PUBLISH_HTTP_ADDRESS=127.0.0.1`, or firewall the port); otherwise every user shares the proxy's login rate limit. Passkeys and Web Push need HTTPS.
- **Inbound SMTP**: publish the listener on port 25 (`PUBLISH_SMTP_ADDRESS=0.0.0.0`, `PUBLISH_SMTP_PORT=25`), set `MAIL_HOSTNAME` to the host the customer's MX points at, and add `SMTP_TLS_KEY`/`SMTP_TLS_CERT` for STARTTLS.
- **Database**: the bundled `db` is fine for one instance; for a managed PostgreSQL set `DATABASE_URL` (it wins over the bundled one) and start only `mailflare` (`docker compose up -d --no-deps mailflare`).
- **Storage**: set all four `B2_*` values, or blobs stay in the `mailflare-data` volume.
- **Bot protection**: `NEXT_PUBLIC_TURNSTILE_SITE_KEY` is compiled into the image, so rebuild after setting it; `TURNSTILE_SECRET_KEY` is read at runtime.
- **Web Push**: one `VAPID_*` key pair per instance (`npm run push:keys` in the repository).
- **Backups**: the daily backup writes to the bucket (B2, or `/data/blobs/backups`); also back up the PostgreSQL database.
- **AGPL**: a modified Mailflare served to customers must offer them its source; see `FORK.md`, "AGPL: source for users", before the first customer.
