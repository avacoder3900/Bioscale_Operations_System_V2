# CLAUDE.md — Coding Standards for Bioscale Operations System V2

> **Security:** All auth, permission, and session code MUST follow patterns in [`SECURITY.md`](SECURITY.md). Read it before modifying any auth-related files.

## Stack
- **Framework:** SvelteKit 2 + Svelte 5
- **Database:** MongoDB Atlas + Mongoose 9
- **Language:** TypeScript (strict mode)
- **Styling:** Tailwind CSS
- **Auth:** Cookie-based sessions, bcrypt password hashing
- **IDs:** nanoid strings (not ObjectId)

## File Structure

```
src/
├── routes/                    # SvelteKit file-based routing
│   ├── +layout.svelte         # Root layout
│   ├── +layout.server.ts      # Root auth check
│   ├── login/                 # Public auth routes
│   ├── spu/                   # Main app routes (protected)
│   ├── kanban/                # Kanban board
│   ├── documents/             # Document control
│   ├── opentrons/             # Lab robot control
│   └── api/                   # API endpoints
├── lib/
│   ├── components/            # Shared Svelte components
│   ├── server/
│   │   ├── db/
│   │   │   ├── connection.ts  # Mongoose connection singleton
│   │   │   ├── models/        # All 53 Mongoose models
│   │   │   └── middleware/    # Sacred + immutable middleware
│   │   ├── auth.ts            # Session management utilities
│   │   └── permissions.ts     # Permission checking
│   ├── stores/                # Svelte stores (DO NOT MODIFY)
│   ├── utils/                 # Client-side utilities (DO NOT MODIFY)
│   └── types/                 # TypeScript types
├── app.html                   # HTML template (DO NOT MODIFY)
└── hooks.server.ts            # Auth middleware (session validation on every request)
```

## Deployment Rules (MANDATORY)

**NEVER deploy to Vercel from local (`npx vercel deploy` / `vercel deploy --prod`).** This has already
caused untraceable deployments in this project — a deployment with no git metadata means nobody can
find the branch/commit it came from later. Always:
1. Commit on your branch (see Branches And Commits below; only owners commit on `master`).
2. `git push origin <branch>` to GitHub.
3. Let Vercel's GitHub integration build/deploy from that push (preview for branches, production for
   `master`). If the GitHub integration isn't firing (check the Vercel dashboard's Deployments tab
   before assuming this), fix *that* — don't route around it with a local CLI deploy.

Every deployment must be traceable to a GitHub commit. If you ever must deploy from local as a one-off
exception, log it immediately in `progress.txt` per the Deployment Log Entries format below so it stays
traceable.

<!-- hub:branches-and-commits:start (identical in AGENTS.md and CLAUDE.md; change both together, scripts/validate-commit-msg.test.mjs compares them) -->
### Branches And Commits

**Branches.** Production is `master`; Vercel deploys it on every push. There is no `dev` or `main`.
- **Owners (Jacob, Alejandro)** may push to `master` directly.
- **Everyone else, every intern and every agent session** works on a branch named
  `feat/<short-name>` or `fix/<short-name>` (sessions: `hub/<username>/<TASK-123>`), pushes it, and
  opens a pull request to `master`. Vercel builds a preview for the branch; test there.
- A pull request merges when the automated check is green. No approving review is required. Use
  "Squash and merge" unless the branch's history matters.
- Never deploy from a local machine (`vercel deploy`). Every deployment must trace to a commit.
- Firmware is different: every change needs Jacob's review before merge.

**Commits.**
- An agent session never pushes to `master`, whoever started it. It pushes its branch and opens a
  pull request.
- The automated check is the job `check` in `.github/workflows/check.yml`. Run the same thing locally
  with `npm run check:ci` (type check; fails only on errors that are not in
  `scripts/check-baseline.json`) and `npm run test:unit`. Never add an error to the baseline to get a
  green check.
- People write a clear message; no format is enforced on a person's own commits.
- A commit made by a hub agent session (started with Spawn in BIMS) is authored by the hub bot and
  names the person who asked in trailers. The `commit-msg` hook (`scripts/hooks/commit-msg`) refuses
  a session commit that does not look like this:

  ```
  <type>(<area>): <subject, 72 characters or fewer>     type: feat | fix | docs | chore | refactor | test

  <body: what changed and why, wrapped at 100>

  Task: TASK-123
  Requested-by: <BIMS username> <the person's GitHub noreply address>
  Co-authored-by: <Full Name> <the same address>
  Hub-Session: <agent session id>
  ```
<!-- hub:branches-and-commits:end -->

### Progress Log Heartbeat (MANDATORY)

Update `progress.txt` at least once per hour of active session work — every 30 minutes when the
session involves substantial, ongoing changes. Don't wait until the end of a session to write it up;
if the session is interrupted, the log should still reflect what was actually done.

Each entry:
```
================================================================================
YYYY-MM-DD — <branch-name> — <one-line summary>
================================================================================
What was built/changed/fixed, in the existing narrative style (see entries below this
section for the established tone/detail level). Include: files touched, root cause if
it's a fix, and `npm run check` status (error count vs. the current baseline).
```

### Deployment Log Entries (MANDATORY)

Any time a deployment (preview or production) is created for a branch, log it — don't rely on the
Vercel dashboard alone, since deployment history there is not branch/commit-searchable the way this
file is. Append to the relevant progress.txt entry:
```
Deployment: <preview|production> — <deployment URL>
Source: branch <branch-name> @ commit <short-sha>
Retrieve this exact code: git checkout <branch-name> at commit <short-sha>
  (or: git log <branch-name> --oneline to find it if the branch has since moved on)
What this deployment is for: <one line — what feature/fix it's meant to demonstrate or test>
```

## Rules

### DO NOT MODIFY
- `src/lib/stores/`
- `src/lib/utils/` (client-side)
- `src/app.html`, `src/app.css`
- `static/`

> **Svelte UI freeze lifted (2026-06-19):** `.svelte` files and `src/lib/components/` are no longer frozen and may be modified. (`stores/`, `utils/`, `app.html`, `app.css`, and `static/` remain off-limits unless explicitly authorized.)

### Server Files (what you CAN modify)
- `+page.server.ts` — load functions and form actions
- `+layout.server.ts` — layout data loading
- `+server.ts` — API endpoints
- `src/lib/server/` — all server-side code
- `src/hooks.server.ts` — auth middleware

### UI Text (MANDATORY)
Decided by Alejandro 2026-11-04:
- **Capitalize every word of every title**: buttons, headings, tabs, labels, chips, column headers,
  placeholders ("Return To Home", "Stage Calibration", "Force Off"). Units stay lower case ("Pulse (ms)").
- **Titles describe what they do, so add no extra text**: no explanatory sentences under headings, no
  hint lines, no em-dash asides or parenthetical explanations. If something needs explaining, give it a
  better title.
- **No emojis in simple titles** (headings, buttons, labels). The one exception: ⚠ in place of the word
  WARNING on a warning message.
- Messages that report what happened (errors, results, live status) stay, kept short.
- Labels the user dictates go in verbatim, capitalization included.

## Coding Patterns

### Load Functions
```typescript
import { connectDB } from '$lib/server/db/connection';
import { SomeModel } from '$lib/server/db/models';
import { requirePermission } from '$lib/server/permissions';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
    requirePermission(locals.user, 'resource:read');
    await connectDB();
    
    const items = await SomeModel.find({ active: true })
        .select('name status createdAt')
        .sort({ createdAt: -1 })
        .lean();
    
    return { items: JSON.parse(JSON.stringify(items)) };
};
```

### Form Actions
```typescript
import { fail, redirect } from '@sveltejs/kit';
import { generateId } from '$lib/server/db/models';
import { AuditLog } from '$lib/server/db/models';

export const actions = {
    create: async ({ request, locals }) => {
        requirePermission(locals.user, 'resource:write');
        await connectDB();
        
        const data = await event.request.formData();
        const name = data.get('name')?.toString();
        if (!name) return fail(400, { error: 'Name is required' });
        
        const item = await SomeModel.create({
            _id: generateId(),
            name,
            createdBy: { _id: event.locals.user._id, username: event.locals.user.username },
            createdAt: new Date()
        });
        
        await AuditLog.create({
            _id: generateId(),
            action: 'create',
            resourceType: 'some_resource',
            resourceId: item._id,
            userId: event.locals.user._id,
            username: event.locals.user.username,
            timestamp: new Date(),
            details: { name }
        });
        
        throw redirect(303, `/spu/resource/${item._id}`);
    }
};
```

### API Endpoints
```typescript
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
    const apiKey = event.request.headers.get('x-api-key') 
        || event.request.headers.get('x-agent-api-key');
    if (apiKey !== process.env.AGENT_API_KEY) {
        return json({ error: 'Unauthorized' }, { status: 401 });
    }
    
    await connectDB();
    const data = await SomeModel.find().lean();
    return json({ data });
};
```

### Sacred Document Mutations
```typescript
// Always check finalization before mutating
const doc = await SacredModel.findById(id);
if (doc.finalizedAt) {
    return fail(400, { error: 'Cannot modify finalized document. Use corrections.' });
}

// Corrections for finalized docs
await SacredModel.findByIdAndUpdate(id, {
    $push: {
        corrections: {
            field: 'fieldName',
            oldValue: doc.fieldName,
            newValue: newValue,
            reason: 'Reason for correction',
            correctedBy: { _id: user._id, username: user.username },
            correctedAt: new Date()
        }
    }
});
```

### Serialization
Always serialize Mongoose documents for SvelteKit:
```typescript
// Use .lean() for queries (returns plain objects)
const items = await Model.find().lean();

// JSON round-trip to strip Mongoose internals
return { items: JSON.parse(JSON.stringify(items)) };
```

## Validation Commands
```bash
npm run check          # TypeScript + Svelte type checking — the gate before every commit
npm run test:contracts # Run 84 contract tests against running app
npx tsx scripts/seed.ts # Seed test data
```

**Do not run a local production build (`npm run build` / `vite build`) as a pre-commit gate.** Decided by
Alejandro 2026-10-22: it takes 10+ minutes on the Windows workstations and dies in Node's default 4 GB heap
during the Vercel adapter step, and it was never a requirement here. Vercel builds every push on Linux (preview
for branches, production for `master`) and the result shows on the PR checks; that is the build check. The gate
is `npm run check` plus the unit tests that cover the change.

## Common Pitfalls
- **Don't use ObjectId** — all `_id` fields are nanoid strings
- **Don't forget `await connectDB()`** — Mongoose connection is lazy
- **Don't forget `.lean()`** — without it, Mongoose returns heavy documents
- **Don't forget JSON serialization** — SvelteKit can't serialize Mongoose docs directly. Always `JSON.parse(JSON.stringify(data))` before returning from load functions, especially for user objects in layouts.
- **Don't skip audit logging** — every mutation gets an AuditLog entry
- **Don't forget `_id: false` on subdocument arrays** — Mongoose auto-adds ObjectId `_id` to every subdocument unless you opt out. ObjectId breaks SvelteKit serialization. Use `_id: false` for data-only subdocs, or `_id: { type: String, default: () => generateId() }` for trackable subdocs.
- **Don't skip `requirePermission()`** — every load function and action needs it. See [SECURITY.md](SECURITY.md).
- **Labware definitions are shared by every robot** — editing a tip rack or tube rack in `labware_definitions` moves every robot at its next run start (auto re-sync). Per-robot rack placement is `robot_labware_offsets` (CALIB-5). Full list: `docs/agent/INVARIANTS.md`.
- **The `.py` applies labware offsets** — on API 2.18+ `set_offset()` overrides anything in `POST /runs`; rack offsets travel as `tiprack_offset_*` / `tuberack_offset_*` run-time parameters.
- **Shipping a protocol change** — refresh `opentrons_protocols.fileContent` (`scripts/refresh-stored-protocols.ts`); robots only re-upload automatically when labware wells change, otherwise Sync.
- **Barcode scan boxes: never block the input while a scan is being checked.** A scanner gun is a keyboard: it types the whole label (36-char UUID) plus Enter in a burst, ready or not. If the box is `disabled` during the server round trip, or Enter is ignored while busy without clearing the text, the next label is truncated into fragments or glued onto the previous one (`<uuid><uuid>`). Bitten three times: scan-in (2026-09-25), audit (10 carts counted as 13) and the Loose box (merged codes saved as carts) on 2026-11-02. Every scan box must: stay enabled and focused; on Enter take the value and **clear the box immediately**; push the code onto a queue that one worker posts **in order**; dedupe against scanned + queued; drop results for a panel the operator has left. Reference: `scanForAudit` / `pumpAudit` and the scan-in queue in `buckets/+page.svelte`. Server side, any path that **creates** a cart from a scanned code must call `assertNotMergedBarcode` and refuse codes that are not a whole label (`isCartBarcode` in `bucket-service.ts`).
- **Indexes are not created on boot** — `autoIndex`/`autoCreate` are off (PERF-01 BM-05). After adding a `schema.index()` or a model, run `npx tsx --tsconfig tsconfig.json scripts/ensure-indexes.ts` (report) then `--apply`. Never `syncIndexes()`: shared collections carry research-app indexes BIMS does not declare.
