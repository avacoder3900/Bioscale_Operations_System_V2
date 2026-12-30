# Key rotation

Source: PRD 01 (key-caller lockdown), section 6. This file records **dates and names only**. Never
write a key value, a hash of one, or a fragment of one here, in chat, in a ticket or in a commit.

## Runbook

Run in this order.

1. **Make the repo private** (Alejandro: GitHub → repo → Settings → Danger zone). Verify: the repo URL
   in a private browser window answers 404.
2. **Generate new values** (Jacob or Alejandro), once per key:
   `openssl rand -base64 48 | tr -d '=+/' | cut -c1-48`
3. **Set them in Vercel** (team owner): Project → Settings → Environment Variables, type *Sensitive*,
   Production and Preview separately with different values. Add `MCP_API_KEY`, `MCP_INTERNAL_KEY`,
   `HUB_RUNNER_KEY`; replace `AGENT_API_KEY`, `FLOOR_SYNC_KEY`, `CRON_SECRET`. Every value is 32
   characters or longer and no two are equal, or BIMS treats them as unset.
4. **Redeploy** production from `master`. Verify: `GET /api/agent/health` with the old key answers 401
   and with the new key 200.
5. **Update each caller** with its new key and check its own health signal: OT-2 bridge, step-program
   runner, scanner bridge, floor server (`AGENT_API_KEY` and `FLOOR_SYNC_KEY`), research app, Mocreo sync.
6. **Re-add the Claude connector** with the new `MCP_API_KEY` sent as a header
   (`Authorization: Bearer`). Verify: `list_collections` works. `/api/mcp/k/<key>` is gone; `?key=` on
   `/api/mcp` stops being read on 2027-01-28.
7. **Delete old copies** on the Mini (PRD 03) and anywhere else the old values were written down.
8. **Record** the rotation below.

## Schedule

| Key | Where it lives | Routine | Owner |
| --- | --- | --- | --- |
| `AGENT_API_KEY` | Vercel; each caller in step 5 | Every 90 days | Alejandro |
| `MCP_API_KEY`, `MCP_INTERNAL_KEY` | Vercel; the Claude connector | Every 90 days | Alejandro |
| `HUB_RUNNER_KEY` | Vercel; `~/hub/runner/runner.key` | Every 90 days | Jacob |
| `FLOOR_SYNC_KEY`, `CRON_SECRET` | Vercel; floor server | Every 90 days | Alejandro |
| `VAPID_PRIVATE_KEY` (PRD 19; server only, with `VAPID_PUBLIC_KEY` and `VAPID_SUBJECT`) | Vercel | Only if exposed: a new pair turns every phone's notifications off until Turn On is tapped again | Jacob |
| Voice-notes webhook key (PRD 06) | Vercel; the voice-notes app | Every 90 days | Jacob |
| GitHub bot token (PRD 10) | `~/hub/keys/github.env` | Every 90 days (the token expires) | Jacob |
| MongoDB logins: BIMS, analysis read-only (PRD 11) | Atlas; Vercel; `~/hub/keys` | Every 180 days | Jacob |
| Particle API users (PRD 11) | Particle; Vercel | Every 180 days | Jacob |
| Telegram bot token (PRD 03 step 7) | Telegram | Once, at retirement | Jacob or Javier |

The intervals and owners are defaults (Claude); nobody has decided them.

Rotate at once, whatever the schedule says, when: a value appears in a commit, a log, a chat, a
screenshot or an agent's output; a person who could read it leaves; a machine that holds it is lost,
sold or re-imaged.

Each routine rotation is a `/list/routine` item (PRD 12, kind `pm`) assigned to the owner, so it shows
on that person's list when due. Each one ends with a row in `docs/agent/KEY-ROTATION.md`.

## Record

| Date | Keys rotated (names only) | Done by | Verified by |
| --- | --- | --- | --- |
| | | | |
