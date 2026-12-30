# Code flow setup — the steps only a person can do

Source: PRD 10 (code flow: organization, accounts, branches, commits, checks). Written 2026-12-29.

Nothing in this file has been done yet. Every step below happens in a browser on GitHub or Vercel,
signed in as the person named. No agent session does any of it. Do the parts in order; inside a part,
do the steps in order. Tick a box only after its **Verify** line is true.

What is already in the repo (no action needed, it is just waiting for these steps):

| File | What it is |
| --- | --- |
| `.github/workflows/check.yml` | The automated check. Job name `check`. Runs on pull requests to `master` and pushes to `master` |
| `scripts/check-baseline.mjs`, `scripts/check-baseline.json` | Make the check fail only on new type errors and new failing unit tests |
| `scripts/validate-commit-msg.mjs`, `scripts/hooks/commit-msg` | The commit message check for hub agent sessions |
| `AGENTS.md`, `CLAUDE.md` → "Branches And Commits" | The one branch rule, identical in both files |

Names used below: **org** = the new GitHub organization (`Brevitest`, or `brevitest-inc` if taken);
**BIMS repo** = `Bioscale_Operations_System_V2`; **bot** = the Mini's GitHub account (suggested
login `brevitest-hub-bot`).

---

## Part 1 — Make the BIMS repo private (today, on its own)

Do this first and do not wait for anything else: key material is readable in the public repo.

- [ ] **1.1 Make BIMS private**
  - Who: Alejandro (the repo is under his account `avacoder3900`).
  - Where: github.com → `avacoder3900/Bioscale_Operations_System_V2` → Settings → General → scroll to
    "Danger Zone" → "Change repository visibility" → "Change visibility" → "Change to private" →
    confirm by typing the repo name.
  - Verify: open the repo URL in a private browser window (signed out). It shows a 404 page.
  - Then check: Vercel still deploys. Push any small commit to a branch; a preview appears in
    Vercel → the BIMS project → Deployments. If it does not, the commit's author is not a member of
    the Vercel team; see step 5.4.
  - Note: making it private does not un-publish what was already copied. PRD 01 rotates the keys.

## Part 2 — Create the organization

- [ ] **2.1 Create the org**
  - Who: Jacob.
  - Where: github.com → your avatar (top right) → "Your organizations" → "New organization" →
    choose **Team** → name `Brevitest` (if taken: `brevitest-inc`) → contact email → "This
    organization belongs to: A business or institution" → name "Brevitest".
  - Verify: `https://github.com/<org>` opens and shows you as the only member.
- [ ] **2.2 Confirm the Team plan**
  - Who: Jacob.
  - Where: org → Settings → Billing and licensing → Overview.
  - Verify: "Current plan" reads **Team**. Expected cost at the start: 7 seats × $4 = $28 a month
    (Jacob, Alejandro, Leo, Nicholas, Andres, Zane, the bot). Each intern adds $4 while a member.
- [ ] **2.3 Require two-factor sign-in**
  - Who: Jacob.
  - Where: org → Settings → Authentication security → tick "Require two-factor authentication for
    everyone in the organization" → Save.
  - Verify: the box stays ticked after reloading the page.
- [ ] **2.4 Set the base permission to Read**
  - Who: Jacob.
  - Where: org → Settings → Member privileges → "Base permissions" → **Read**.
  - Verify: the dropdown shows Read.
- [ ] **2.5 Add Alejandro as an owner**
  - Who: Jacob invites, Alejandro accepts.
  - Where: org → People → "Invite member" → Alejandro's account → role **Owner**.
  - Verify: org → People shows two people with the role Owner.
- [ ] **2.6 Create three teams**
  - Who: Jacob or Alejandro.
  - Where: org → Teams → "New team", three times: `engineering`, `interns`, `bots`.
    Leave "Visible". Repo access is set in Part 4 after the transfers.
  - Verify: org → Teams lists the three names.
- [ ] **2.7 Invite the members**
  - Who: Jacob or Alejandro. Each person uses **their own** GitHub account; nobody shares a login
    (GitHub's terms allow one personal account per person). Interns too.
  - Where: org → People → "Invite member" for Leo, Nicholas, Andres, Zane (role Member) → add each to
    team `engineering`. Interns go in `interns` only.
  - Verify: org → People shows each person as a member (not "Pending") with "2FA" shown as enabled.

## Part 3 — The bot account

- [ ] **3.1 Decide which account is the bot** (PRD 10 open item 5)
  - Who: Jacob.
  - Decision: reuse `aiagentcode001` only if Jacob controls its email and its two-factor device.
    Otherwise create a new account.
- [ ] **3.2 Create the bot account** (skip if reusing)
  - Who: Jacob. This is the one machine account a person may set up under GitHub's terms.
  - Where: sign out of GitHub (or use a private window) → github.com/signup → login
    `brevitest-hub-bot` → an email address Jacob controls.
  - Verify: `https://github.com/brevitest-hub-bot` opens.
- [ ] **3.3 Turn on two-factor for the bot and store the recovery codes**
  - Who: Jacob, signed in as the bot.
  - Where: avatar → Settings → Password and authentication → "Enable two-factor authentication".
    Save the recovery codes in the company password manager, in the bot's entry.
  - Verify: the page shows "Two-factor authentication: Enabled"; the password manager entry has the
    password, the two-factor secret and the recovery codes.
- [ ] **3.4 Add the bot to the org, team `bots`**
  - Who: Jacob invites; then accept the invitation signed in as the bot.
  - Where: org → People → "Invite member" → the bot → role Member → team `bots`.
  - Verify: org → Teams → `bots` lists the bot.
- [ ] **3.5 Note the bot's noreply address**
  - Who: Jacob, signed in as the bot.
  - Where: avatar → Settings → Emails → tick "Keep my email addresses private". The page then shows
    an address like `123456789+brevitest-hub-bot@users.noreply.github.com`.
  - Verify: that address is written in the password manager entry. The runner needs it as the
    bot's `user.email`.
- [ ] **3.6 Create the bot's token** (do this after Part 4, when the repos are in the org)
  - Who: Jacob, signed in as the bot.
  - Where: avatar → Settings → Developer settings → Personal access tokens → Fine-grained tokens →
    "Generate new token". Resource owner: the org. Expiration: 90 days. Repository access: "Only
    select repositories" → BIMS, research, hub. Permissions → Repository: **Contents: Read and
    write**, **Pull requests: Read and write**, Metadata: Read (set automatically). Nothing else: no
    Administration, no Actions, no Secrets, no Workflows.
  - If the org requires approval for fine-grained tokens: org → Settings → Personal access tokens →
    Pending requests → approve (Jacob, as owner).
  - Where it goes: on the Mini, in `~/hub/keys/github.env`, file mode 600, owner `agent001`. Paste it
    there yourself; do not send it through chat and do not ask a session to place it.
  - Verify: the token's page lists exactly three repositories and exactly the permissions above. Put
    a calendar reminder 80 days out to rotate it.
- [ ] **3.7 Each person: note your own noreply address and put it in BIMS**
  - Who: every person who will press Spawn.
  - Where: GitHub → avatar → Settings → Emails → "Keep my email addresses private" → copy the
    `…@users.noreply.github.com` address. Then BIMS → Account → GitHub login and noreply address.
  - Verify: BIMS → Account shows both values. Without them the runner refuses to commit for you.

## Part 4 — Move the repos

Order: BIMS first, then the research app, then the consumer apps, then firmware when Leo agrees.
Every repo must already be private before it moves (step 1.1 for BIMS).

- [ ] **4.1 Transfer BIMS to the org**
  - Who: Alejandro (current owner). He must be an org owner or be allowed to create repos in it
    (he is an owner after 2.5).
  - Where: the BIMS repo → Settings → General → "Danger Zone" → "Transfer ownership" → new owner:
    the org → type the repo name to confirm.
  - Verify: `https://github.com/<org>/Bioscale_Operations_System_V2` opens for a member; the old
    `avacoder3900/…` address redirects to it; issues and pull requests are still there.
- [ ] **4.2 Everyone points their clone at the new address**
  - Who: each person with a clone, and whoever looks after the Mini's clones.
  - Where: in the clone: `git remote set-url origin https://github.com/<org>/Bioscale_Operations_System_V2.git`
  - Verify: `git remote -v` shows the org address and `git fetch` works.
- [ ] **4.3 Set the default branch to `master`** (it is `NEWDEV` today, which is stale)
  - Who: Jacob or Alejandro.
  - Where: BIMS repo → Settings → General → "Default branch" → the two-arrows button → choose
    `master` → "Update" → "I understand, update the default branch".
  - Verify: the repo's front page shows `master` in the branch dropdown; "New pull request" offers
    `master` as the base.
- [ ] **4.4 Give the teams access to BIMS**
  - Who: Jacob or Alejandro.
  - Where: BIMS repo → Settings → Collaborators and teams → "Add teams": `engineering` → Write;
    `interns` → Write; `bots` → Write.
  - Verify: the page lists the three teams with the role Write.
- [ ] **4.5 Transfer the other repos** — same clicks as 4.1, 4.2 and 4.4 for each:

  | Repo | Current owner (does the transfer) | Teams with Write |
  | --- | --- | --- |
  | `brevitest-research-v2` | Jacob (`Quickj10`) | `engineering`, `interns`, `bots` |
  | `bioscale-app`, `bioscale-business`, store | their owners | `engineering` |
  | Device firmware | Leo, when he agrees | `engineering` only; interns per person |
  | `hub` (new, created in the org) | Jacob creates it | `engineering`, `bots` |

  - Verify, per repo: it is listed under org → Repositories with the label **Private**.

## Part 5 — Vercel

- [ ] **5.1 Install the Vercel GitHub app on the org**
  - Who: a Vercel team owner who is also an org owner (Jacob).
  - Where: vercel.com → the Brevitest team → Settings → Git → "GitHub" → "Add" / "Manage" (this opens
    GitHub) → choose the org → "Only select repositories" → the transferred repos → Install.
  - Verify: GitHub → org → Settings → GitHub Apps lists "Vercel" with those repos.
- [ ] **5.2 Reconnect each Vercel project to the moved repo**
  - Who: the same person.
  - Where: Vercel → the project → Settings → Git → "Connected Git Repository". If it still shows the
    old owner or says disconnected: "Disconnect", then "Connect Git Repository" → the org's repo.
    Check "Production Branch" is `master`.
  - Verify: the page shows `<org>/<repo>` and production branch `master`.
- [ ] **5.3 Test with a branch before trusting `master`**
  - Who: any member with a clone.
  - How: `git checkout -b fix/vercel-reconnect-test && git commit --allow-empty -m "test: vercel reconnect" && git push origin fix/vercel-reconnect-test`
  - Verify: Vercel → project → Deployments shows a new **Preview** for that branch within a minute or
    two. Then delete the branch.
- [ ] **5.4 Add the bot to the Vercel team and link its GitHub account** (one seat, $20 a month)
  - Who: a Vercel team owner invites; Jacob accepts signed in as the bot.
  - Where: Vercel → team → Settings → Members → "Invite Member" → the bot's email → role Member.
    Then, signed in to Vercel as the bot: Account Settings → Authentication → "Connect" GitHub →
    sign in to GitHub as the bot.
  - Why: on a private repo Vercel builds a commit only when its author is a member of the Vercel
    team. Without this, every session's preview is refused.
  - Verify (after the runner uses the bot): a branch pushed by the bot gets a Preview deployment.
- [ ] **5.5 Each person links their own GitHub account in Vercel** (same reason)
  - Who: every person who pushes.
  - Where: Vercel → Account Settings → Authentication → GitHub → "Connect".
  - Verify: the page shows your GitHub login as connected.
- [ ] **5.6 Check the bill** (PRD 10 open item 4)
  - Who: a Vercel team owner.
  - Where: Vercel → team → Settings → Billing.
  - Verify: the member count and the per-member price match what was approved ($20 for the bot).

## Part 6 — Land the repo files, then protect `master`

- [ ] **6.1 Merge the pull request that carries the workflow and the branch text**
  - Who: Jacob (prototype work on `hub/prototype` is not pushed until he says so).
  - Verify: on that pull request the check named **check** appears and goes green. It must have run
    at least once, or GitHub will not offer its name in step 6.2.
- [ ] **6.2 Create the `master` ruleset on BIMS**
  - Who: Jacob or Alejandro (org owner).
  - Where: BIMS repo → Settings → Rules → Rulesets → "New ruleset" → "New branch ruleset".
    - Name: `master`. Enforcement status: **Active**.
    - Bypass list: "Add bypass" → **Organization admin** (the owners) → mode "Always". Add nothing
      else: not `bots`, not `interns`, not `engineering`.
    - Target branches: "Add target" → "Include by pattern" → `master`.
    - Rules — tick exactly these:
      - **Restrict deletions**
      - **Block force pushes**
      - **Require a pull request before merging** → required approvals: **0**
      - **Require status checks to pass** → "Add checks" → type `check` → pick the one from GitHub
        Actions. Leave "Require branches to be up to date" unticked.
    - Create.
  - Why the bypass matters: it is what lets Jacob and Alejandro keep pushing straight to `master`
    while everyone else, and the bot, must use a pull request with a green check.
  - Verify: the three tests in Part 7.
- [ ] **6.3 Allow auto-merge and squash merges**
  - Who: Jacob or Alejandro.
  - Where: BIMS repo → Settings → General → "Pull Requests": tick "Allow squash merging" and "Allow
    auto-merge". Optional: tick "Automatically delete head branches".
  - Verify: a pull request page shows the "Enable auto-merge" button.
- [ ] **6.4 Firmware repo ruleset** (after its transfer)
  - Who: Jacob.
  - Where: firmware repo → add a `CODEOWNERS` file with `* @<Jacob's login>`; then Settings → Rules
    → Rulesets → new branch ruleset on the default branch: "Require a pull request before merging" →
    required approvals **1** → tick "Require review from Code Owners"; "Require status checks to
    pass" if the repo has a check; "Block force pushes". Bypass list: Jacob only.
  - Verify: a test pull request without Jacob's approval shows merging as blocked.

## Part 7 — Prove it works (the PRD's acceptance tests)

- [ ] As the bot (on the Mini, once `gh` there is the bot): `git push origin HEAD:master` is
  **rejected** with a message that names the ruleset. — Who: Jacob, at the Mini.
- [ ] As Jacob: a direct push to `master` succeeds and Vercel deploys it to production.
- [ ] As a non-owner member or intern: a direct push to `master` is rejected; pushing `feat/<name>`
  succeeds, a preview URL appears, and the pull request can merge once `check` is green, with no
  review.
- [ ] `gh auth status` on the Mini shows only the bot (PRD 03 step 11 does the switch).
- [ ] Open a pull request that adds an obvious type error (`const n: number = 'x';` in a `.ts`
  file under `src/`): `check` goes red. Close it without merging.
- [ ] The signed-out browser test from 1.1 still shows 404.

## Commit messages (reference; nothing to click)

A commit made by a hub agent session must look like this; the hook refuses it otherwise:

```
<type>(<area>): <subject, 72 characters or fewer>     type: feat | fix | docs | chore | refactor | test

<body: what changed and why, wrapped at 100>

Task: TASK-123
Requested-by: <BIMS username> <the person's GitHub noreply address>
Co-authored-by: <Full Name> <the same address>
Hub-Session: <agent session id>
```

Who is checked: only session commits. The hook treats a commit as a session commit when the
environment has `HUB_SESSION_ID`, or the branch is `hub/<username>/<task>`, or
`git config hub.session` is true. A person committing by hand on `master`, `feat/*` or `fix/*` is not
checked at all.

The hook is **not installed** by cloning the repo. Two ways to install it:

1. For one clone or worktree (what the runner should do for each session worktree):
   ```sh
   git config extensions.worktreeConfig true
   git config --worktree core.hooksPath /absolute/path/to/scripts/hooks
   ```
   (In an ordinary clone, plain `git config core.hooksPath scripts/hooks` is enough. Because people
   are exempt, it is safe to set this in a clone people also use.)
2. Or copy `scripts/hooks/commit-msg` into the clone's `.git/hooks/` and keep it executable.

Try it by hand: `node scripts/validate-commit-msg.mjs path/to/message.txt` (exit code 0 = accepted).
Tests: `npm run test:scripts`.

Honest limits: `git commit --no-verify` skips any local hook, and trailers are text, not proof. The
proof of who asked is the BIMS session record the `Hub-Session` line points to; what keeps a session
off `master` is the ruleset in 6.2, not the hook.

## The check's baseline (reference)

`master` had 12 type errors (4 files) and 1 failing unit test when the check was added. They are
listed in `scripts/check-baseline.json`; the check fails only on anything not listed.

- Fixed one? Run `node scripts/check-baseline.mjs types --update` (or `unit --update`) and commit the
  smaller file. The check prints a reminder when the list can shrink.
- Never add an entry to get a green check.
- Still to add: the secret scan step runs by itself once `scripts/scan-secrets.ts` exists (PRD 01).
  The contract tests are not part of the check; they need a running app, a database and a key.

## Follow-ups, not blocking

- Delete the roughly 450 stale remote branches; remove the 546 tracked "OneDrive - Linbeck Group…"
  files.
- Replace the bot's 90-day token with a GitHub App (short-lived tokens).
- `AGENTS.md` step 4 of the Ralph Loop still says to run `npm run build`; `CLAUDE.md` says not to.
  Someone should pick one.
