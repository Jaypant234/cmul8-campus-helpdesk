# Campus Help Desk

A small ticket queue for a campus help desk, built for the CMUL8 Forward Deployed Engineer work sample.

## 1. Project overview

Riya runs a campus help desk. Her problems were:

- Two volunteers fixed the same printer.
- Identical printers sit in different rooms, so a title alone is not enough.
- The queue stays open all morning, so nobody knows what is still waiting.
- At shift change she needs to see what is waiting, who is working on what, and how the last problem was fixed.
- Finished jobs must be kept.

This app lets volunteers report a problem (title and room), claim it, resolve it with a note, and filter the queue. Every ticket keeps its owner and resolution note after it is resolved.

## 2. Features

| Feature | Behaviour |
|---|---|
| Report a problem | Title and room are required. Blank and whitespace-only values are rejected by the server. Every report gets a unique ID, even when titles match. |
| Claim a ticket | Needs a volunteer name. Only an Open ticket can be claimed. The claim is a single guarded database `UPDATE`, so the first successful claim always wins. The losing volunteer is told who already has the ticket. |
| Resolve a ticket | Only an In progress ticket can be resolved, and a note is mandatory. The owner, ID and note are kept, and a resolved time is saved. Repeat resolution is rejected. A confirmation step appears before resolving. |
| Filter the queue | Dashboard, All, Open, In progress and Resolved views. The totals always cover the whole queue, whichever view is active. Search covers ID, title, room, volunteer and note. |
| Starter data | Tickets #1 to #4 keep their IDs. Mira's ticket (#2) is In progress and the others are Open. Missing rooms show "Room not recorded". |

## 3. Technology stack

- **Frontend:** HTML, CSS and vanilla JavaScript in a single file (`public/index.html`). No build step and no external requests.
- **Backend:** Node.js with plain `node:http` locally, and Vercel serverless functions in production. Both call the same shared code.
- **Database:** SQLite file locally and [Turso](https://turso.tech) (hosted SQLite) in production, both through `@libsql/client`.
- **Hosting:** Vercel.
- **Tests:** Node's built-in test runner (`node:test`).

The only runtime dependency is `@libsql/client`.

## 4. Project structure

```
.
├── public/index.html      Dashboard (HTML, CSS and JS)
├── server.mjs             Local dev server (serves the page and the API)
├── lib/
│   ├── db.mjs             Database connection, repeatable migration, sample data
│   ├── tickets.mjs        Validation and the create / claim / resolve / list logic
│   └── api.mjs            HTTP layer shared by the local server and Vercel
├── api/                   Vercel functions: tickets.mjs, claim.mjs, resolve.mjs
├── test/api.test.mjs      Automated API, concurrency and migration tests
├── vercel.json            URL rewrites and security headers
├── .env.example           Placeholder environment variables
└── desk.sqlite            Local database (created on first run, not committed)
```

## 5. Prerequisites

- Node.js 22.13 or newer (24 LTS also works) and npm
- Git
- For deployment: a free Vercel account and a free Turso account

## 6. Local installation and running

```bash
git clone <your-repository-url>
cd <repository-folder>
npm install
node server.mjs        # or: npm start
```

Open <http://127.0.0.1:3030>. Set `PORT` to use another port.

The first run creates `desk.sqlite` and loads the four starter tickets. Delete `desk.sqlite` to start fresh.

## 7. Database setup

### Schema

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PRIMARY KEY | Assigned by the database, so every ticket is unique. |
| `title` | TEXT NOT NULL | Up to 120 characters. |
| `room` | TEXT | Up to 60 characters. `NULL` for starter tickets, which had no room. |
| `status` | TEXT NOT NULL | `open`, `in_progress` or `resolved` (enforced by a CHECK constraint). Default `open`. |
| `owner` | TEXT | Volunteer who claimed the ticket. `NULL` while open. |
| `resolution_note` | TEXT | Required when resolving. Up to 1000 characters. |
| `created_at`, `updated_at`, `resolved_at` | TEXT | UTC ISO 8601 timestamps. `resolved_at` is `NULL` until resolved. |

### Fresh database and migration

`initDb()` in `lib/db.mjs` runs when the server (or a Vercel function) first starts and is safe to run repeatedly:

1. Creates the starter's original table (`id`, `title`, `owner`) if it does not exist.
2. Adds any missing columns with `ALTER TABLE`, using `PRAGMA table_info` to see what is there.
3. Inserts the four starter tickets with `INSERT OR IGNORE`, so existing IDs are never overwritten.
4. Backfills legacy rows: a row with an owner becomes `in_progress`, a row without one stays `open`, and a blank owner is normalised to `NULL`.
5. Creates an index on `status`.

A fresh database and a database created by the original starter therefore end up with the same schema. IDs and existing data are never deleted or reset. The starter had no timestamps, so starter tickets get the time of the first start as their created time.

### Using Turso instead of the local file

Leave `TURSO_DATABASE_URL` unset locally to use `desk.sqlite`. To point a local run at Turso, copy `.env.example` to `.env` and fill it in. **Be careful:** with those values set, local runs read and write the same data as production.

## 8. Environment variables

| Variable | Required | Description |
|---|---|---|
| `TURSO_DATABASE_URL` | Production | Turso database URL, for example `libsql://name-org.turso.io`. If unset locally, `desk.sqlite` is used. On Vercel the app refuses to start without it. |
| `TURSO_AUTH_TOKEN` | Production | Turso auth token. Keep it server-side. |
| `PORT` | No | Local server port (default 3030). |

Secrets are read only on the server and never sent to the browser. `.env` is git-ignored and `.env.example` holds placeholders only.

## 9. API documentation

All bodies are JSON. Errors have the form `{ "error": "message", "code": "CODE", "field": "optional" }`. Responses are sent with `Cache-Control: no-store`.

### `GET /tickets`

Returns every ticket and the totals for the **whole** queue. The optional `?status=open|in_progress|resolved` filters the `tickets` list but never changes `counts`.

```json
{
  "tickets": [
    {
      "id": 2, "title": "Projector flickers", "room": null,
      "status": "in_progress", "owner": "Mira", "resolution_note": null,
      "created_at": "2026-12-18T11:03:00.000Z", "updated_at": "2026-12-18T11:03:00.000Z",
      "resolved_at": null
    }
  ],
  "counts": { "total": 4, "open": 3, "in_progress": 1, "resolved": 0 }
}
```

### `POST /tickets`

Body: `{ "title": "Printer offline", "room": "Room 214" }`. Returns `201` with `{ "ticket": {...}, "message": "Ticket #5 reported." }`.

### `POST /claim`

Body: `{ "id": 3, "name": "Asha" }`. Returns `200` with the updated ticket.

### `POST /resolve`

Body: `{ "id": 3, "note": "Replaced the toner" }`. Returns `200` with the updated ticket. The owner is left unchanged.

### Status codes and error codes

| Status | Code | When |
|---|---|---|
| 400 | `INVALID_INPUT` | Blank, whitespace-only, missing, wrongly typed or too long values, or a bad `id` / `status`. |
| 400 | `INVALID_JSON` | Body is not valid JSON or not a JSON object. |
| 404 | `NOT_FOUND` | No ticket with that ID, or an unknown route. |
| 405 | `METHOD_NOT_ALLOWED` | Wrong HTTP method for the route. |
| 409 | `ALREADY_CLAIMED` | Someone else already has the ticket. The message names them. |
| 409 | `ALREADY_CLAIMED_BY_YOU` | The same name tried to claim it again. |
| 409 | `ALREADY_RESOLVED` | Claiming or resolving a resolved ticket. |
| 409 | `NOT_IN_PROGRESS` | Resolving a ticket that has not been claimed. |
| 413 | `BODY_TOO_LARGE` | Request body over 8 KB. |
| 500 | `SERVER_ERROR` | Unexpected failure. The response is generic, and details go only to the server log. |

## 10. Testing

### Automated

```bash
npm test
```

The suite uses a temporary SQLite file and checks:

- Starter data, kept IDs, and statuses (Mira In progress, others Open).
- Creating tickets, rejecting blank / whitespace / zero-width / missing / wrong-type input, and unique IDs for identical titles.
- Claiming, repeat claims, claims on in-progress and resolved tickets, unknown tickets, and bad input.
- **Concurrency:** 15 simultaneous claims through two separate database connections give exactly one winner, and the final owner is that winner. Simultaneous resolves also give exactly one winner.
- Resolving, mandatory notes, repeat resolution, and that the owner and note persist and are visible afterwards.
- Counts stay full-queue under every filter, and the invalid filter is rejected.
- Persistence through a brand-new connection.
- Invalid JSON, wrong methods, unknown routes, and a simulated database failure returning a generic 500.
- Migration of a legacy starter database, and that running it again changes nothing.

The browser UI was exercised separately with a scripted DOM test against the real server (not included in the repository).

### Manual checks on the live app

1. Open the URL in a private window (no sign-in needed).
2. Create a ticket and find it in a second browser or profile.
3. Open the same ticket in two tabs and claim it as two different volunteers. The first stays the owner and the second sees a clear message.
4. Resolve it with a note. Record the ID, owner and note.
5. Redeploy and confirm the same ID, owner and note are shown.
6. Check All, Open, In progress and Resolved filters and the four totals.

## 11. Deployment (Vercel + Turso)

1. Push the repository to GitHub.
2. Create a Turso database (Turso dashboard or `turso db create <name>`).
3. Get its URL (`turso db show <name> --url`) and a token (`turso db tokens create <name>`).
4. In Vercel, import the repository with the **Other** framework preset and no build command.
5. Add `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` under Settings → Environment Variables (Production). Alternatively connect Turso through the Vercel Storage tab, which adds both variables for you.
6. Redeploy so the variables take effect.
7. Under Settings → Deployment Protection, turn off Vercel Authentication for production so reviewers can open the app without signing in.

`vercel.json` rewrites `/tickets`, `/claim` and `/resolve` to the functions in `api/`, and the page is served from `public/`.

### Production verification

- `GET /tickets` returns the four starter tickets on a new database.
- Create, claim and resolve a ticket, then redeploy. The ID, owner and note must be unchanged, because the data lives in Turso and not in the deployment.
- If `libsql://` connections fail, change the start of `TURSO_DATABASE_URL` to `https://`.

## 12. Design decisions

- **The database enforces "first claim wins".** Claiming is one statement, `UPDATE ... WHERE id = ? AND status = 'open' AND owner IS NULL`, and the number of changed rows decides the outcome. There is no read-then-write in application code that two requests could slip between. Resolving uses the same pattern with `status = 'in_progress'`. A follow-up read only explains why a request lost.
- **One database driver everywhere.** Using `@libsql/client` locally and in production means the same SQL runs in both places and is covered by the local tests. The starter used `node:sqlite`, so this is the main change from the original setup.
- **One shared code path.** `lib/` holds all rules. `server.mjs` and the Vercel functions are thin wrappers, so local behaviour matches production.
- **The server validates everything.** The browser checks are only for convenience.
- **Counts come from the server for the whole queue.** The UI never counts filtered rows, so the totals cannot drift when filters change.
- **Nothing is deleted.** Resolved tickets stay in the table, with the owner and note.
- **The page is in `public/`** so only the page is served statically, not the source code.
- **Safe rendering.** User text is inserted with `textContent`, never as HTML.
- **No-store responses** so a shared queue is never served from a cache.

## 13. Known limitations

- **No sign-in.** The brief allows this. Anyone with the link can claim or resolve, and volunteer names are not verified.
- **No automatic updates.** Another volunteer's change appears after Refresh or the next action. If the page is stale, the server still refuses conflicting actions and the message explains the real state.
- **Any volunteer can resolve any in-progress ticket**, not only its owner. This is worth confirming with the client.
- **Names are free text**, so "asha" and "Asha" are treated as the same person only for the "already claimed by you" message.
- **No editing, reopening or deleting** of tickets.
- **Starter tickets have no room**, and their created time is when the database was first set up.
- **No pagination.** The whole queue is loaded at once, which is fine at help-desk scale.
- **The first request after idle time is slower** on Vercel because of a serverless cold start.
- **The layout was checked on desktop.** Tablet and phone layouts are implemented with responsive CSS but should be checked on real devices..
