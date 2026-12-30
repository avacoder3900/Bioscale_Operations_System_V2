# Hub prototype — local dev stack

Runs BIMS on this Mac against a **local** MongoDB filled with mock data. No production data, ever.

## One-time setup

```bash
brew services start mongodb/brew/mongodb-community   # listens on 127.0.0.1:27017 and ::1 only
```

`.env` (git-ignored) must hold:

```
MONGODB_URI=mongodb://127.0.0.1:27017/bims_dev
BIMS_BASE_URL=http://localhost:5173
CRON_SECRET=<any random string>
AGENT_API_KEY=<any random string>
```

Optional, only for the features that use them: `HUB_RUNNER_KEY` (runner API; unset = 503),
`ANTHROPIC_API_KEY` (voice note LLM pass; unset = one item per spike).
Never copy values from another environment's `.env`.

## Seed

```bash
npx tsx --tsconfig tsconfig.json scripts/seed-hub-dev.ts --reset   # drop bims_dev, then seed
npx tsx --tsconfig tsconfig.json scripts/seed-hub-dev.ts           # add what is missing, keep edits
npx tsx --tsconfig tsconfig.json scripts/ensure-indexes.ts --apply # after --reset: all schema indexes
```

The seed refuses to run unless every host in `MONGODB_URI` is `127.0.0.1` / `localhost` and the
database is `bims_dev`. It creates only the unique/TTL indexes its own data relies on; run
`ensure-indexes.ts --apply` for the rest (including the routine unique index once that model lands).

## Run

```bash
npm run dev          # http://localhost:5173/login
```

## Logins

Password for all: `hub-dev-2026` (dev database only).

| User | Role | Spawn (`agent:run`) |
| --- | --- | --- |
| jacob, alejandro | Admin | yes |
| nick, zane | Engineer | yes: none, bims, docs |
| andres | Engineer (all areas) | yes: every area (`agent:run:firmware`, `agent:run:analysis`) |
| intern1 | Engineer (no agent) | no |
| viewer | Viewer (read only, no list of their own) | no |

## What the seed holds

- 46 tasks `TASK-001…046` (counter set to 46): 40 with `listStatus` (6 holding, 16 on list, 6 doing,
  5 waiting, 6 done, 1 dropped) and 6 legacy-only (`[legacy] …`, no `listStatus`) for the status mapping.
- 3 cleaning areas, 6 cleaning schedules (2 with a fixed owner, 4 for the roster), 1 cleaning roster
  with all six users, `hub_settings { _id: 'hub', spawnEnabled: true }`.
- 8 voice memos over the last week (eod, spike, meeting, unsorted). `agent_sessions` starts empty.

## Seed options and guards (PRD 11 R7–R12)

- `--date YYYY-MM-DD` pins "today" for every generated date.
- Exit codes: 0 ok, 1 a guard refused, 2 an error.
- Guards: plain `mongodb://` only, every host local, database `bims_dev`, and after connecting the
  `users` collection must hold 50 documents or fewer.
- Also seeded so pages render: 3 SPUs (`BT-M01-9999-9001…3`), 5 parts, 2 equipment, 1 assay. No
  Particle token or product is seeded; nothing in the dev stack calls the Particle cloud.

## Work areas, Particle products, analysis login (PRD 11)

- Spawn check: `checkSpawnWorkArea(user, taskId, body?.workArea)` in `src/lib/server/hub/work-areas.ts`.
  Firmware and analysis need `agent:run:firmware` / `agent:run:analysis` on top of `agent:run`.
- Picker: `src/lib/components/hub/WorkAreaPicker.svelte`.
- Particle: `/particle/settings` → Products. With no product configured BIMS behaves as before (one
  token). Once a product is added, only configured products are read, and a device in a Field product
  accepts `get_state` and `upload_log` only. Product documents are `integrations` with
  `type: 'particle_product'`.
- Analysis login: `node scripts/hub/atlas-analysis-role.mjs` prints the role; it never connects.
  A new model fails `src/lib/server/hub/analysis-collections.test.ts` until its collection is
  classified in `scripts/hub/analysis-collections.mjs`.
