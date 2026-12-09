# Floor Helper (lab iMac)

Runs on the lab iMac as the user `brevitest`, next to `com.bims.linkmon` and `com.bims.ot2relay-b14`.
In Experimental (Step Program) mode the Run page in Chrome reads the run's live state from it and sends
Pause / Resume / Stop / Recover / Grab Tip to it, so they reach the runner on B07 over the cables
(Mac -> arm Pi -> B07) even when the internet is down. Protocol mode does not use it.

It holds no cloud keys and makes no internet calls. Node 20 or newer, no npm packages.

## Listeners

| Address | Who | Routes |
| --- | --- | --- |
| `127.0.0.1:8790` | Chrome on this Mac | `GET /health`, `GET /run/:runId`, `POST /run/:runId/control` (allowed Origins only) |
| `10.77.0.81:8790` (`lanHost`) | The runner on B07, through the arm Pi's forward | `POST /runner/state`, `GET /runner/control` (`x-floor-key`) |

The routes are the Floor Helper Contract v1. The control refusals are BIMS's `controlRefusal`, ported to
`lib/refusal.mjs`; both are tested against `test/refusal-cases.json`.

## Install (no admin password)

1. Node 20 on the lab iMac lives under nvm: `/Users/brevitest/.nvm/versions/node/v20.20.2/bin/node`
   (`/usr/local/bin/node` there is an old v10, and launchd has no node on its PATH). The plist calls the nvm
   path directly; if nvm moves to another version, change that path. Copy the helper out of the repo so a
   branch switch in the checkout never changes the running helper:

   ```sh
   mkdir -p ~/bims-floor-helper && cp -R services/floor-helper/. ~/bims-floor-helper/
   ```

2. Make the key and the config:

   ```sh
   mkdir -p ~/.config
   KEY=$(openssl rand -hex 24)
   cat > ~/.config/bims-floor-helper.json <<JSON
   {
     "key": "$KEY",
     "lanHost": "10.77.0.81",
     "port": 8790,
     "allowedOrigins": [
       "https://bioscale-operations-system-mongodb.vercel.app",
       "http://localhost:5176",
       "http://localhost:5180"
     ]
   }
   JSON
   chmod 600 ~/.config/bims-floor-helper.json
   echo "$KEY"
   ```

   Put the same key in the runner's `.env` on B07 as `FLOOR_HELPER_KEY`, with
   `FLOOR_HELPER_URL=http://169.254.42.1:8790` (the arm Pi's cable address).
3. Install and start the agent:

   ```sh
   cd ~/github/Bioscale_Operations_System_V2
   cp services/floor-helper/com.bims.floor-helper.plist ~/Library/LaunchAgents/
   launchctl load -w ~/Library/LaunchAgents/com.bims.floor-helper.plist
   ```

4. Check it:

   ```sh
   curl -s -H 'Origin: http://localhost:5176' http://127.0.0.1:8790/health
   tail -f ~/Library/Logs/bims-floor-helper.log
   ```

   `{"ok":true,...,"runner":null}` until the runner posts its first run state.

The `10.77.0.81` listener comes up when that address exists on the Mac; until then the log says
`EADDRNOTAVAIL; retrying in 10 s` and the local listener works on its own.

## Update, restart, remove

```sh
git pull                                                   # new code
launchctl kickstart -k gui/$(id -u)/com.bims.floor-helper  # restart
launchctl unload -w ~/Library/LaunchAgents/com.bims.floor-helper.plist && rm ~/Library/LaunchAgents/com.bims.floor-helper.plist
```

## State on disk

`~/.config/bims-floor-helper-state.json` (or `stateFile` in the config) keeps the last 10 runs' state and
local controls, so a helper restart mid-run keeps the control numbering and the last state. Safe to delete
when no run is on.

## Chrome

The page calls `http://localhost:8790` from the BIMS origin. Chrome may ask once to let the site reach
devices on the local network: allow it. Until then (or in another browser) the page uses BIMS as always.

## Tests

```sh
node --test services/floor-helper
```
