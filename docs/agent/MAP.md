# Map

Where things are, for an agent session started from the list. People edit this file; nothing
generates it. Keep it under 8 KB (a unit test checks). Anything marked `(to confirm)` is listed
again at the bottom.

## Repos

| Repo | What it holds | Default branch | Deploys to | Owner |
|---|---|---|---|---|
| BIMS (`Bioscale_Operations_System_V2`) | The operations app: SvelteKit, MongoDB. List, plans, voice notes, manufacturing, inventory, documents, robots, devices | `master` | Vercel, production on every push to `master`, a preview per branch | Jacob, Alejandro |
| Firmware | SPU device firmware | `main` | Devices, by people only | Jacob reviews every change; repo name and host (to confirm) |
| Research app (`brevitest-research-v2`) | Assay research: experiments, calibration, analysis | (to confirm) | Vercel (to confirm) | Jacob |
| Runner (`~/hub/runner` on the Mini) | `runner.mjs`: claims session requests from BIMS, starts each one in tmux, renders `START.md`, carries notes and the handoff back | `main` | Runs on the Mini; local git repo, no remote yet | Jacob |
| Analysis | No repo. An analysis session gets a read-only database login and an empty folder | none | none | Jacob |

Hub PRDs are in `~/hub/prds` on the Mini (not in a repo yet).

## Where things live in BIMS

- List: `src/lib/server/list/`, pages `src/routes/list/`, API `src/routes/api/list/`
- Plans: `src/lib/server/plans/`, pages `src/routes/list/plans/`
- Goals (Now, Next, Later; tasks sit under them; only management creates one): `src/lib/server/goals/`, pages `src/routes/list/goals/`, API `src/routes/api/list/goals/`
- Voice notes: `src/lib/server/voice-memos/`, page `src/routes/list/voice/`
- Hub sessions: `src/lib/server/hub/`, runner API `src/routes/api/hub/runner/`, page `src/routes/list/sessions/`
- Phone app: `src/routes/app/`
- Routine work (cleaning, maintenance, supply): `src/lib/server/routine/`, `src/lib/server/cleaning/`, page `src/routes/list/routine/`
- Inventory: `src/routes/parts/`, `src/routes/inventory/`, `src/routes/bom/`
- Documents: `src/routes/documents/`
- Models: `src/lib/server/db/models/` (one file per collection, exported from `index.ts`)
- BIMS connector tools: `src/lib/server/mcp/bims-mcp.ts`

## Docs an agent should read first

- `CLAUDE.md`: coding standards, branches, commits, UI text rules
- `SECURITY.md`: before any auth, permission or session code
- `docs/agent/INVARIANTS.md`: things that must stay true on the robot side
- `docs/agent/HUMAN-ONLY.md`: what only a person may do
- `docs/agent/TASK-STANDARD.md`: what a list item needs before work starts
- `progress.txt`: the running log; add an entry for your work

## Skills and tools

BIMS connector tool families (names start with): `kanban_`, `list_`, `device_wi_`, `voice_memo`,
`research_analysis_`, `research_calibration_`, `research_fill_lot_`, `research_reagent_lot_`,
`research_export_`, `operations_`, plus single tools for parts, inventory, equipment, documents,
SPUs, test results, approvals and messages. A session has these only if its work area gives it a
key (to confirm per area).

Skills: `~/.claude/skills/` on the Mini. Hub sessions run with hooks off and auto memory off.

What each work area gives a session:

- `none`: an empty folder. No repo, no keys, no database.
- `bims`: its own branch of the BIMS repo (`hub/<username>/<TASK-n>`) and the local development database. No production keys.
- `firmware`: the firmware repo, build and unit tests only. No serial ports, no field devices.
- `analysis`: a read-only database login. No write access. No repo.
- `docs`: a folder for documents and the BIMS document and list tools. No database login.

## People

| Username | Name | Role | Owns |
|---|---|---|---|
| `jacob` | Jacob Quick | Technical lead | BIMS, firmware review, runner, research app, hub |
| `alejandro` | Alejandro Valdez | Operations manager, manufacturing | Manufacturing, inventory, routine work, UI text rules |
| (to confirm) | Javier Garza | CEO | (to confirm) |
| `andres` | Andres Thrailkill | R&D engineer | (to confirm) |

## Things that are not here

- No production writes: no production database, no production API calls that change data, no deploys.
- No serial ports and no USB flashing. Devices on the Mini are watched by another program.
- No secrets: no `.env` files, keys or tokens in a session, in `START.md`, or in a note.
- No push to `master` or `main`. A session works on its branch.
- No email, messages or posts.

## Open questions for Jacob

1. Firmware repo: its name, where it is hosted, and who besides Jacob may merge.
2. Research app: default branch and where it deploys.
3. Javier Garza's BIMS username and what he owns.
4. What Andres owns.
5. Which work areas give a session the BIMS connector tools.
