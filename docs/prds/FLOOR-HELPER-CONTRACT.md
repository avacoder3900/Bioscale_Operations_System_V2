# Floor Helper Contract (v1) — shared by the runner agent and the Mac helper/page agent

Purpose: in Experimental (Step Program) mode, the BIMS Run page opened in Chrome on the lab iMac shows live run
status and sends Pause / Resume / Stop / Recover / Grab Tip LOCALLY (Mac -> arm Pi -> B07 over cables), so they work
even if the internet drops mid-run. Protocol mode is untouched. The helper holds NO cloud keys and has NO page of its own.

## Network
- Helper: Node 20, zero npm dependencies, listens on port 8790 on 127.0.0.1 (browser) and 10.77.0.81 (runner).
- Runner on B07 reaches it at FLOOR_HELPER_URL (default unset = feature off), e.g. http://169.254.42.1:8790
  (the arm Pi forwards its eth1 port 8790 to 10.77.0.81:8790; set up separately).
- Browser reaches it at http://localhost:8790 from the production page origin
  https://bioscale-operations-system-mongodb.vercel.app (also allow http://localhost:5176, http://localhost:5180
  for dev). Chrome's Private/Local Network Access: answer OPTIONS preflights with
  Access-Control-Allow-Origin: <origin>, Access-Control-Allow-Private-Network: true, allowed methods/headers.

## Auth
- Runner <-> helper: header `x-floor-key: <FLOOR_HELPER_KEY>`, a local-only random key in the runner's .env and the
  helper's config file (~/.config/bims-floor-helper.json on the Mac). Never a cloud key.
- Browser -> helper: only from the allowed Origins and only on the 127.0.0.1 listener. Browser requests never carry
  the floor key. Runner routes refuse requests without the key; browser routes refuse requests that are not from
  127.0.0.1 or lack an allowed Origin.

## Runner -> helper
POST /runner/state   (x-floor-key)  body = the same run summary the runner puts in its BIMS heartbeat `run` field:
  {deviceId, runId, state, reason, controlSeq, localControlSeq, seq, current:{ot2, arm}, carts:[cart outcomes so far],
   tips?, version, at (epoch ms, runner clock)}
  Sent at once on every change (step change included: it is LAN, free) and as a keepalive every 5 s during a run,
  one final post at the terminal state. Fire-and-forget with a short timeout (1 s); never blocks motion.
  Answer: {ok:true, control: <newest pending local control or null>}  (piggy-back, like the old events answer).
GET /runner/control?runId=&after=<localSeq>&waitMs=<<=20000>  (x-floor-key)
  Long-poll. Answers {seq, action, by:{username}, at} for the next local control with seq > after, or 204 at timeout.
  action is one of 'pause' | 'resume' | 'stop' | 'abort' | 'retryTip:<A1..H12>' (same as BIMS RunnerControlAction).

## Browser -> helper
GET  /health                -> {ok, version, runner:{deviceId, runId, lastSeenAt} | null}
GET  /run/:runId?after=<seq>&waitMs=<<=20000>  -> {state: <latest runner summary>, controls:[{seq, action, at, by, ackedAt}],
       updatedAt} ; long-poll returns early when state.seq or controls change (after = last state.seq seen).
POST /run/:runId/control  {action, by:{_id, username}}  -> {seq} | 409 {error} using the same refusal rules as BIMS
       `controlRefusal` (e.g. 'Stop Already Sent', 'Grab Tip Already Sent', nothing after a terminal state).
  Local control seqs are the helper's own counter per run (1, 2, 3...), separate from BIMS control seqs.
  A control is "acked" when a runner state arrives with localControlSeq >= its seq.

## Runner rules
- Two control sources: BIMS (existing long-poll + heartbeat answer, seq = controlSeq) and the helper (seq = localControlSeq).
  Each source's seq is tracked separately; every control is applied once; applying is idempotent (pause while paused = no-op).
- Every local control is journaled as an event (source 'local', seq, action, by.username) so BIMS records it and writes
  the same audit_log row a cloud control writes, when the journal is uploaded at the end of the run.
- Helper unreachable = feature silently off for that moment (note once in the journal when it goes down / comes back).
  The run never waits on the helper.

## Page rules (BIMS Run page, StepRunPanel)
- Experimental mode only. On load, probe http://localhost:8790/health (short timeout). If it answers and its runner is the
  run being shown: read status from the helper (long-poll) and send the five buttons to the helper. Otherwise behave
  exactly as today (cloud). If the helper stops answering mid-run, fall back to cloud automatically, and back again.
- Same look and same buttons as today; no new fields, no new text beyond a short status word if strictly needed.
- Protocol-mode parts of the Run page do not change.
