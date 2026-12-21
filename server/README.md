# Bookling server

Accounts, library sync, uploaded books and daily reading reminders for Bookling. Everything lives in
one SQLite file. **No npm dependencies**: Node 22.13+ with its built-in `node:sqlite`.

## Run

```sh
cd server
docker compose up -d --build        # edit docker-compose.yml first (domain, origin, e-mail)
# or without Docker:
npm start                            # PORT=8787 DB_PATH=./bookling.db
```

Then point the app at it: build with `VITE_API_URL=https://bookling.example.com`, or type the address in
Settings → "Hesap ve eşitleme". The app must be served over HTTPS and the server needs HTTPS too.

## Settings (environment variables)

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8787` | Listen port |
| `DB_PATH` | `./bookling.db` | SQLite file (back this up: it is everything) |
| `ALLOWED_ORIGIN` | `*` | The app's origin, e.g. `https://mifarosa.github.io` (CORS) |
| `ALLOW_REGISTRATION` | `true` | `false` closes sign-ups |
| `QUOTA_MB` | `200` | Storage per user (books + sync data) |
| `MAX_BOOK_MB` | `60` | Largest single book upload |
| `TRANSFER_HOURS` | `24` | How long a book waits for the device that asked for it before it is deleted |
| `TRUST_PROXY` | `false` | `true` behind Caddy/nginx so rate limits use the real client IP |
| `VAPID_SUBJECT` | `mailto:admin@example.com` | Contact sent to push services |

The Web Push (VAPID) key pair is generated on first start and kept in the database.

## API

`POST /auth/register|login|logout`, `GET /me`, `GET|PUT /sync/state` (versioned, `409` on conflict),
`GET /books`, `PUT|GET|DELETE /books/:uid` (`?keep=1` keeps it, otherwise it is a short-lived transfer copy), `GET|PUT /transfers`, `POST /books/:uid/received`, `GET /vapid`, `POST /push/subscribe|unsubscribe|done`,
`GET /health`.

## Books

Every book a user has is kept on the server (gzip, counted against `QUOTA_MB`), so a new device gets the whole
library as soon as it signs in. A user can switch this off per book ("Sunucuda sakla" in the reader's Aa menu);
such a book is then only **relayed**: a device that lacks it asks for it, the device that has the file uploads it
on its next sync, and the copy is deleted as soon as the asking device has it, or after `TRANSFER_HOURS`.

## Notes

* Passwords are hashed with scrypt; sessions are random tokens stored hashed, valid 90 days.
* Failed logins are rate limited per IP + e-mail. Books are stored gzip-compressed, a typical novel is 0.3–1 MB.
* Reminders are checked once a minute; a reminder is sent once a day, skipped if the goal is already met.
