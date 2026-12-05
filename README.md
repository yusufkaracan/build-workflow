# build-workflow: an always-on agent pipeline

This keeps at least one agent working on something valuable in the repos cloned under one folder of your choosing (`grindDir`), and needs your input only rarely. It applies Theo's "tokenmaxxing" workflow (see `breakdown.md`) to one always-on Linux machine, minus the multi-account proxy. Everything needed to rebuild it is in this repo; see **Set up from scratch**.

## How it works

```
          GitHub issues (the queue)                     T3 Code (the workers)
agent:ready ────────► task job ────► PR into main ───────► you merge
agent:improvement ──► implement ──► PR into agent/improvements ─► squash-merged by the agent
                                                   │
          nothing queued? ──► plan job             └─► umbrella PR agent/improvements → main ─► you merge
          ("improvement turn") files the next agent:improvement issue
```

**The pump** (`agentctl tick`) runs every 10 minutes from a systemd user timer, and again immediately whenever a job finishes. It makes no LLM calls. On each run it:
1. Marks jobs that never started or stopped heartbeating as stalled, and frees their issues.
2. Reads your quota dashboard (`ai-quota-dashboard`, `127.0.0.1:7417`) and free RAM to decide how many workers may run (`maxWorkers`, 5 here). One run starts only as many new workers as free RAM can hold above `minFreeMemMb`, at about `memPerWorkerMb` each.
3. Fills free slots in priority order:
   1. **task:** issues you labeled `agent:ready`.
   2. **implement:** improvement issues filed by the planner.
   3. **plan:** only when 1 and 2 are both empty, the improvement turn for the repo that has waited longest.
4. Launches each job as a fresh T3 thread through a T3 webhook. Each thread runs `agentctl job brief <id>` and follows the playbook it prints (`playbooks/`).

There is never more than one job per repo at a time.

**The improvement turn** (`playbooks/plan.md`):
- The planner keeps a vision issue in each repo, labeled `agent:vision`, describing the repo's **ultimate form**: what it would be once its value is maximized. It also records an honest assessment of where the repo is today, a roadmap, and what only you can unblock. Roadmap items link the issues filed for them, and the pump refreshes their status on every tick (`#12 (📦 stacked)`, and `✅ Done — ` on an item once all its work has landed), so the roadmap doesn't go stale between plan turns.
- **The planner owns the product direction.** Besides fixes and features, it may change a repo's direction, redesign it completely, or widen or narrow its scope. It makes those product calls with **the council**, not with you:
  - It convenes the council (the `council` skill: Claude Opus, GPT Sol and Gemini at high effort) for every product decision: setting or changing the ultimate form, a direction change, redesign or scope change, choosing the next feature, or a product question it would otherwise have asked you. It doesn't for fixes, tests, CI, performance, refactors, or the next slice of a direction already chosen.
  - Each council's reasoning is posted on the vision issue as a `🤖 Council: <question>` comment: every member's recommendation and reasons, where they disagreed, and what was decided and why. The vision's **Direction** section states the current direction and links the council that set it. Issues that follow from it link the record too.
  - The planner weighs arguments, not votes. Without a majority of the members who answered it takes the most reversible option any member recommended. A missing member (an outage or an exhausted quota) doesn't stop the council: it runs with the others and the record names who was missing. Only when no member answers does the turn skip product decisions. A direction stays for at least 14 days unless your directives change or a landed slice shows it doesn't work.
  - Your directives and decisions still bind the council, and nothing reaches `main` until you merge the umbrella PR.
  - `agentctl council-check <job>` gates each council on a fresh reading: Claude quota ample or normal, the week not projected to run out early, and free RAM for three more agents. Low Codex quota just leaves the GPT member out, and low or unreadable Gemini quota the Gemini member: Antigravity gives no clean error when its Gemini quota is used up, it waits on a browser sign-in until T3 gives up after 5 minutes and starts it again, so that member would never answer. It gives the job a 45-minute lease: the pump's usual 60-minute stall timer only starts after it, so the job isn't counted as stalled while the council works. Without that, the turn makes no product decision and picks a fix, hardening, or the next slice instead. If the reason is the weekly projection, it files nothing new.
- Each turn it picks the single highest-value next step that an agent can actually do *here*: no new credentials, paid services or GUI steps, verifiable by tests, CI or a headless check, and small enough for one PR. A redesign or direction change is filed as slices, each leaving the product working, so you can merge the umbrella at any point.
- It files that step as an `agent:improvement` issue. The next pump tick hands the issue to an implement job.
- Anything only you can settle (credentials or accounts, spending, a deploy, production data, something irreversible outside the code, legal questions, personal content, going against your directives, a check in a GUI app) becomes its own `agent:decision` issue: one question, lettered options, and the agent's recommendation. Any job that gets stuck on such a question files one the same way. The vision issue's "Needs the owner" section just links them.
- Decisions already waiting for you stay yours. To hand one to the agents, answer "your call" or "let the council decide": the next plan turn settles it with the council.

**Decisions** (`src/decisions.ts`):
- The daily digest asks you every open `agent:decision` issue, numbered, with its options. Reply in the "🤖 Agent pipeline" thread (`3: B`, `3: B, but only on the PDF`, `resume#7: remove it`), or comment on the issue on GitHub. The pump picks up GitHub comments on its next run.
- Your answer is recorded word for word, through `agentctl decide`:
  - on the decision issue, which is then closed,
  - in the vision issue's **Owner decisions** section, as `you decided (#n): <question> → <answer>`, plus a Log line. Planners treat that section as binding, like Owner directives,
  - on every issue listed under the decision's `## Blocks`. Those issues lose `agent:needs-human`, so they're picked up again.
- **Then agents act on it.** Each answer stays pending until a plan job acts on it. Repos with pending answers get plan turns first, even while other work is queued and even after the daily plan cap. Quota pacing and the one-plan-at-a-time limit still apply. The plan job's brief lists the pending answers. For each one it does one of four things:
  - files the work, up to 3 issues per turn,
  - does a one-off action your answer explicitly asks for (cancel a run, close issues, publish a release, change visibility), the only exception to the agents' hard limits,
  - records a "no" in the vision,
  - or opens a `👤` `agent:needs-human` issue for anything only you can do.
- It reports what it handled with `agentctl job finish --decisions`. An answer left unhandled for 3 turns stops getting priority. If a job rewrote the vision issue while you answered, `agentctl job finish` puts your decision back.

**Before any vision work or implementation:**
- **Your checkout** in `grindDir` is brought in line with origin. If your local `main` is ahead, it's pushed; if it's behind, it's fast-forwarded. Nothing is merged or rebased, and uncommitted work is left alone. If it has diverged from origin, or a push fails, agents skip the repo and the digest tells you. Once you've fixed it by hand, the digest and the overview stop listing it: they recheck each stored problem with `git ls-remote` (read-only) and drop it when your `main` matches origin.
- **The stack** is checked first. `main` is merged into `agent/improvements` and checked for conflicts. Any conflict is resolved before anything else starts (`agentctl workspace` enforces this).

**The stack** (`playbooks/implement.md`):
- Each improvement is built on its own branch and opened as a PR. The agent then waits, with `agentctl pr-wait`, until **every** check and code review has finished: CI, Greptile, CodeRabbit, Copilot and the Codex connector. Only then does it change anything.
  - It fixes all findings in one round, pushes once, and waits again.
  - It squash-merges into `agent/improvements` only after a complete, clean round. Nothing is ever merged while a review is still running.
    The `agent/imp-N` branch is then deleted on GitHub and in the agent's clone. If a stale one is left behind, the next job on the repo sweeps it up.
  - If GitHub Actions refuses to start jobs (a private repo's included minutes or budget ran out, or a payment failed), pr-wait lists those checks under `notStarted` instead of as failures and exits 4 (`complete-ci-blocked`). The agent re-runs them once if the block may be over, and otherwise runs the same suites locally as their gate and says so on the PR. pr-wait records the block in `~/.agent-workflow/ci-blocked.json` with GitHub's own timestamps, and the digest and overview list the repo under "Needs you" until a job starts there again, for 3 days after the last refusal, or until the monthly reset on the 1st, whichever comes first. Agents don't file decisions about it.
  - pr-wait never keeps a job alive by itself. If `gh` can't read the PR (a wrong PR number or repo, an expired login) or its inline review comments (a rate limit, say) 5 times in a row, or until its deadline, it exits 5 (`error`) with what to check. It never reports `complete` from a poll whose inline comments it couldn't read, so a rate-limited read can't hide a reviewer's findings. If the job it beats for is no longer running, it exits 6 (`stopped`) at once and the agent stops, as on `STOP`.
  - If no reviewer actually reviews the code, it runs a local Codex review, or a fresh-context Claude subagent when Codex quota is low.
- Improvements keep stacking there behind one **umbrella PR** into `main`, which lists every change with `Closes #N`.
- When you merge the umbrella, the issues close and the next improvement starts a fresh stack from `main`.
- If `main` moves, the stack has `main` merged into it, never rebased. If that merge conflicts, an agent resolves it.

## What you do
- **Read the daily digest.** It posts at 09:00 in the "🤖 Agent pipeline" T3 thread, or you can run `agentctl digest` any time. It leads with anything that needs you, starting with faults of the pipeline itself: the pump hasn't finished a run in 30 minutes (3 timer intervals), the pump's ticks keep failing (3 in a row or for 30 minutes, e.g. on a GitHub rate limit or an expired `gh` login; the fault names the error and what to do, and while the failures are recent it replaces the not-ticking one, since the timer is fine), the quota feed has read `unknown` for an hour (the pump then runs one worker and plans nothing), 2 or more jobs stalled in the digest's window, or a finished job's worktree has resisted deletion for an hour (usually root-owned files a Docker run left behind; the pump retries it every tick, and the digest gives the `chown` that frees it), or an answer you wrote on a decision issue has failed to record twice or for 30 minutes (the pump retries it every 30 minutes; the fault gives the `agentctl decide` command that records it by hand, and the last error). The digest runs from T3, not from the pump, so it still posts when the pump is down.
- **Answer decisions** by replying to the digest in that thread, e.g. `3: B`. Any comment you write on an `agent:decision` issue on GitHub counts as your answer too, so ask follow-up questions in the T3 thread instead.
- **Merge umbrella PRs** when you like what's stacked. To drop a single change, revert its squash commit on `agent/improvements` first. A stack that won't move without you is also listed under "Needs you" in the digest and `overview`, with what to do: the repo has reached `maxStackedPerRepo` (planning there stops until the umbrella lands), or the umbrella PR has been open 48 hours or more, has merge conflicts, or has failing checks. The overview's umbrella attention item then carries `stuck` (`at-cap`, `stale`, `conflicting`, `failing-checks`).
- **Hand an agent a task:** label any issue `agent:ready`. When its PR is ready for you, the issue has `agent:review` only. To ask for changes to that PR, comment on the issue and add `agent:ready` again: the pump launches a follow-up job that continues on the same PR.
- **Steer the vision:** write in the vision issue's *Owner directives* section, or comment on it. The planner and the council treat what you write as binding. To see why a repo went a certain way, read the vision's *Direction* section and its `🤖 Council:` comments.
- **Unblock:** answer `agent:needs-human` issues, then remove the label. If one is waiting on a decision, the digest says so, and answering the decision unblocks it.
- **Stop a repo:** put `agent:paused` on its vision issue. Closing an umbrella PR without merging it pauses the repo automatically.
- **Stop everything:** `agentctl pause`. Running jobs finish; `agentctl resume` restarts. To exclude a repo permanently, add it to `exclude` in `~/.agent-workflow/config.json`.

## Safety rails
- **Isolation:** agents work in their own clones under `~/.agent-workflow/repos`, never in your checkouts in `grindDir`.
- **Nothing reaches `main` without you.** `agentctl stack merge` only merges `agent/imp-*` PRs into `agent/improvements` and refuses any other target.
- **Memory:** heavy commands go through `agentctl heavy`. It runs one at a time machine-wide, waits for free RAM, and enforces a timeout.
  - It passes the command's exit code through; 124 means the command hit `heavyTimeoutMinutes`.
  - Something the command leaves running in the background doesn't keep the lock. The wait for the lock is bounded at `heavyTimeoutMinutes` plus 15 minutes; past that it exits 75 and names the lock file (`fuser -v <lock>` shows the holder).
  - Its heartbeat notes "waiting for the heavy lock" while it waits. If a beat says STOP, it ends the wait or kills the command and everything it started, holding the lock until they are gone, and exits 76.
- **Quota pacing:**
  - 20% of the weekly Claude limit is reserved for you (`quota.reservePct`), so the pump stops at 80% weekly use. You can change the reserve without editing `config.json`, down to a negative reserve that plans for more than the week: see *Owner settings* below.
  - More than 10 points ahead of the weekly pace, or above 70% of the 5-hour window, only 1 worker runs.
  - Above 90% of the 5-hour window, or past the weekly budget, nothing launches.
  - **When the week is on track to run out early, no new improvement ideas are planned.** The projection uses the week-average burn rate, the same one ai-quota-dashboard uses for its "at this pace" line, so the pipeline agrees with what you see there. A busy few hours doesn't stop planning while the week as a whole is on track. Issues already filed by you or by the planner keep being implemented.
  - **No fresh quota reading counts the same way.** That covers the dashboard being down, being unreachable, or a reading more than 2 h old. No new ideas are planned, and filed issues continue with only 1 worker.
  - Subagent teams are allowed only when quota is ample.
- **Agent comments are marked.** Agents post through your GitHub account, so everything they write starts with 🤖. Your own comments (no 🤖) are treated as instructions.
- **Untrusted input:** webhook calls carry only a job id, which must exist on disk. A forged or replayed call can't start work.
- **Retries:** a job that stalls or fails twice marks its issue `agent:needs-human` instead of retrying forever.
- **Eligible repos only:** repos you own with issues enabled, plus any repo of someone else's you list in `contributorRepos` and can push to (WRITE, MAINTAIN or ADMIN). This repo (`build-workflow`) is out of scope unless you set `"includeSelf": true` in `~/.agent-workflow/config.json`. It's recognized by every GitHub remote of your clone, so a fork and the repo it was forked from are both left alone: discovery marks it ineligible, selection never picks it, and cloning, syncing, stacking and merging all refuse it. With `includeSelf`, it's handled like any other repo you own, so it needs a separate checkout in your repos folder and issues enabled (a fork starts with them off). The checkout the pipeline runs from is never worked in or synced either way, because edits to it are live at once. Nothing pulls into it either, with one opt-in exception: agents' changes reach the running pipeline only when you merge the umbrella PR and pull it there yourself (`agentctl pause`, wait for `agentctl status` to show no active jobs, `git pull`, `bun test`, `agentctl resume`), or, with `"selfUpdate": true`, when the pump does those steps for you (see **Self-update** below). While agents work on it, an agent's copy of `agentctl` (inside `~/.agent-workflow`) refuses to run on the live state folder, and `install.sh` refuses to run from such a copy, or to point `agentctl` at a different checkout without `--replace`.
- **Self-update (opt-in).** With `"selfUpdate": true` in `~/.agent-workflow/config.json`, each pump tick checks the checkout the pipeline runs from. You're still the gate: only what you merged into its default branch gets in. The tick:
  - acts only when that checkout is on its default branch and, after a quiet `git fetch origin`, strictly behind `origin/<default>`. Your `agentctl pause` wins: while paused it does nothing, and it never creates or removes the `PAUSED` file.
  - holds new launches (reaping and the rest go on, and the tick decision says `holding launches to update to <sha>`) until no jobs are active, then fast-forwards with `git merge --ff-only`. It never stashes, resets or checks out over your work: tracked uncommitted changes, or history that can't fast-forward, skip the update with a fault in the digest's "Needs you" and launches continue on the current code.
  - installs a changed `bun.lock`, then runs `bun test` and `bun run typecheck` through `agentctl heavy` and `bun agentctl.ts doctor` as fresh processes on the new code, each with a time limit, within 11 minutes in all.
  - if all pass, logs `self-updated <old>..<new>` and ends the tick; the next tick runs the new code. If any step fails, it runs `git reset --hard <old>` (the tree was clean), keeps launches held and raises a `self-update` fault in the digest, `overview --json` and `doctor` (✗). That commit isn't retried; a newer one on origin, a manual pull or `agentctl self-update --clear` (launch on the current code) ends the hold. A tick killed mid-update is rolled back the same way by the next one, but only if HEAD is still the update's own commit. If a rollback can't be done (the reset fails, or HEAD has moved elsewhere), nothing is reset and launches stay held until you've checked the checkout and run `agentctl self-update --clear`.
  - `agentctl self-update` shows its state, and `agentctl self-update --check` fetches and shows what a tick would do, changing nothing else. Turning it off again (remove the key or set it to `false`) drops any hold at the next tick.
  - **With it off**, nothing pulls into that checkout, but you hear about it: at most once an hour the tick reads (never fetches or changes) how far the checkout is behind `origin/<default>`, and once it has been behind for 24h the digest's "Needs you", `agentctl status`, `doctor` (⚠) and `overview --json` show a `live-checkout-behind` fault with the commit count and the pull command (or what to set aside first, if the checkout has uncommitted changes). Pulling, or turning self-update on, clears it.

## Set up from scratch
**You need:**
- **An always-on Linux machine** with a systemd user session. Enable lingering (`sudo loginctl enable-linger $USER`) so the timer keeps running when you're logged out.
- **[T3 Code](https://t3.codes)** running on it, with **T3 Connect remote access** turned on. The worker webhook URL comes from T3's relay.
- **Tools:**
  - `bun` and `git`
  - `gh`, logged in with the `repo` and `workflow` scopes
  - the Claude Code CLI (`claude`) and the Codex CLI (`codex`), both signed in
  - `flock` (util-linux) and `timeout` (coreutils)
- **Optional: [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)** with your ChatGPT accounts signed in, so the Codex review can use all of them.
  - Set `review.proxyUrl` to its OpenAI-compatible URL (`config.json` has `http://127.0.0.1:8317/v1`). Put one of its client API keys (`access.api-keys` in its config) in `~/.agent-workflow/secrets/cliproxyapi-key`, mode 600.
  - The URL must use `https`, or plain `http` to a loopback address (`127.x.x.x`, `localhost`, `[::1]`), so the key never crosses the network unencrypted. With any other URL, `agentctl review` uses the Codex CLI's own login and `agentctl doctor` shows ⚠ on it.
  - Codex then sends the review's model calls to the proxy. The proxy spreads them over the accounts and moves off one that hits its limit.
  - Without the URL or the key file, the review uses the Codex CLI's own login. If the proxy is down, the review fails and the worker falls back to a reviewer subagent. `agentctl doctor` shows a missing key or a proxy that doesn't answer as ⚠, not ✗, since the review still runs.
- **Your repos** cloned side by side in one folder (`grindDir`).
- **For the council:** T3 providers for Claude, Codex and Antigravity (Gemini). The council runs without a member whose provider you don't have.
- **Optional: a quota endpoint** at `quota.url` that returns `{"accounts":[{"provider":"claude"|"openai"|"antigravity","windows":[{"id","usedPct","resetsAt","windowSec"}]}]}`.
  - The owner runs `ai-quota-dashboard` for this. The Claude window ids are `five_hour` and `seven_day`; the Codex ones are `primary` and `secondary`. Antigravity's Gemini windows are the ones whose ids start with `gemini-`; Gemini 4 Argon's own `gemini-argon-*` bucket is ignored, since the council's Gemini member runs Gemini 4 Neon. Without a Gemini reading, councils run without the Gemini member. `seven_day` is required. A missing or null `five_hour` means the plan has no 5-hour cap (Anthropic stopped reporting one for Max in November 2026), so the 5-hour rules are skipped. If a 5-hour window comes back, as `five_hour` or as any model-scoped window 5 hours long, the fullest one applies again.
  - Codex review, and the council's GPT member, count as available while an `openai` account is under 85% of its 5-hour window and 90% of its weekly one, and hasn't hit its limit. When the review goes through CLIProxyAPI, any account will do, since the proxy uses whichever one has room; the council's member is assumed to use the same proxy. Without it, only the first `openai` account counts.
  - Without the endpoint, quota counts as unknown and only 1 worker runs.

**Steps:**
1. **Clone.** Clone this repo, or your fork of it, anywhere; it's excluded from its own loop unless you set `includeSelf`. There's nothing in it to edit: it names no account and no folder. What's yours goes in `~/.agent-workflow/config.json`, which step 3 writes (see **Configuration** below).
2. **Run the tests.** `bun install` installs dev dependencies only (types and TypeScript). Then run `bun test` and `bun run typecheck`.
   `bun test` always runs on a fresh scratch state folder, never `~/.agent-workflow`: `bunfig.toml` preloads `tests/preload.ts`, which points `AGENT_HOME` at a new temp folder (even if you set one), and `tests/isolation.test.ts` fails if it didn't. Run it from the repo root so `bunfig.toml` is picked up.
   CI (`.github/workflows/ci.yml`) runs `bun test` and `bun run typecheck` on every PR and on pushes to `main`.
3. **Install.** Run `./install.sh <folder>`, naming the folder that holds your repo checkouts (it asks if you leave it out). It:
   - installs the `~/.local/bin/agentctl` wrapper and creates `~/.agent-workflow/`,
   - writes your config there: `grindDir` is that folder, and `owners` is the account `gh` is logged in as,
   - links the `council` skill (`skills/council/`) into `~/.claude/skills/`, unless you already have one,
   - enables the `agent-pump` timer, with PATH taken from your machine. Until step 5, the pump just logs "not configured".

   If your quota endpoint isn't at the default address, set `quota.url` in `~/.agent-workflow/config.json`. Re-running it from another checkout while the one `agentctl` is installed from still exists stops with an error; add `--replace` (`./install.sh --replace <folder>`) to move the pipeline to the new checkout.
4. **Preview.** `agentctl repos --refresh` shows which repos are in scope, and `agentctl tick --dry-run` shows what would launch.
5. **Create the control thread in T3 Code.**
   1. Add this repo as a project.
   2. Open a thread on the **project root**, not a worktree, and name it "🤖 Agent pipeline".
   3. Set its model to what workers should run. Here that's Claude Opus 5.5, effort high, fast mode off.
   4. Send it the contents of [`t3/control-thread-bootstrap.md`](t3/control-thread-bootstrap.md). It creates the **Agent job** webhook schedule ([prompt](t3/agent-job-prompt.md)) and the 09:00 **Agent digest** ([prompt](t3/digest-prompt.md)), and saves the webhook URL to `~/.agent-workflow/secrets/webhook-url`.
6. **Start.** Every line of `agentctl doctor` should show ✓ or ⚠. ⚠ means degraded but working: an optional piece is missing (`codex`, the council skill, the `agentctl` wrapper, CLIProxyAPI) or the pipeline is paused. Two lines show what the digest lists, read from local files only (no network, no git): `pipeline faults` (the pump not ticking or its ticks failing, the quota feed unknown for an hour, repeated stalls, job worktrees that can't be deleted, a decision answer that keeps failing to record; a self-update fault stays on its own `live checkout self-update` line) and `repos on hold` (your checkout out of sync with origin, GitHub Actions refusing CI for billing), each item with what to do. They're ⚠ at most, never ✗, so a fault an update didn't cause can't roll back a self-update. `agentctl status` lists the same under `faults:` and `on hold:` and marks a stale `last tick`; when there are none, its output doesn't change. ✗ means jobs can't launch or run, and `doctor` then exits 1. Then run `agentctl kick` to start right away, or wait for the next timer run (at most 10 minutes).

**Changing the worker model later:** reconfigure the control thread, then send it [`t3/recreate-agent-job.md`](t3/recreate-agent-job.md). T3 copies model settings when a schedule is created, so the webhook has to be recreated.

**If the webhook stops working** (a T3 reset can drop it, and every launch then gets `HTTP 404 hook_not_found`), the pump stops launching for that run at the first refusal and tries again on its next run. Refused launches don't count as attempts, and a refused plan launch uses up neither the repo's turn nor the daily plan cap. Only an HTTP error or a refused connection counts as a refusal, and only the status and a short `error` token from the answer are kept. A POST that times out or loses its connection may still have started a thread, so its job stays launched with the issue labeled, and the reaper fails it as an ordinary attempt if no thread starts within `launchTimeoutMinutes`; the outage is recorded either way. The digest opens with a 🚨 banner, `agentctl doctor` shows ✗ on "webhook accepting launches", and `agentctl status` says so. Recreate the webhook with [`t3/recreate-agent-job.md`](t3/recreate-agent-job.md); the warning clears once the URL file changes or a launch succeeds.

**Machine notes:**
- Workers follow `~/.claude/CLAUDE.md` if it exists. Put machine rules there: what not to touch, how to publish previews, memory limits. Also list the services besides GitHub that this machine is logged in to (the `vercel` CLI, for example), so agents know they can use them.
- The playbooks take the hostname and RAM from the machine itself.

## Configuration
Two files, the second on top of the first:
- **`config.json` in the repo:** defaults that suit anyone. It names no account, repo or folder.
- **`~/.agent-workflow/config.json`:** this machine's config. `agentctl init <folder>`, which `install.sh` runs, writes `grindDir`, `owners` and `exclude` there, and keeps whatever the file already says. Any other key from the table can go in it too and replaces the repo's value; `{"quota": {"url": "http://127.0.0.1:9000/api/quotas"}}` changes only the URL. Change this file, not the repo's, so pulling updates never conflicts with your setup.
  - If it isn't valid JSON, `agentctl` stops with an error instead of running on the defaults, which exclude nothing.
  - Coming from a version that kept these three keys in the repo's `config.json`: run `agentctl init <folder>` once, then copy your `exclude` list into the new file.

| Key | Meaning |
|---|---|
| `grindDir` | **This machine's config.** Folder containing your repo checkouts. Every clone there with a GitHub origin is a candidate. |
| `owners` | **This machine's config.** GitHub accounts whose repos are in scope. The first one is "the owner" whose non-🤖 comments are directives. `agentctl init` fills in the account `gh` is logged in as; left empty, that account is looked up on every run. |
| `exclude` | **This machine's config.** `owner/repo` slugs to leave alone. This repo is excluded anyway unless `includeSelf` is set. |
| `contributorRepos` | **This machine's config.** `owner/repo` slugs of repos you don't own but contribute to, with push access. Each is in scope like your own once it's cloned in `grindDir`: its issues are searched repo by repo (`gh search issues --repo`), so the owner's other repos stay out of your queue and digest. Agents post as you (marked 🤖), your comments are the directives, and their changes still reach that repo's `main` only through the umbrella PR, which anyone with merge rights there can merge. Repo settings stay the owner's: agents never change them. |
| `includeSelf` | **This machine's config.** `true` puts this repo (your fork, if you run one) in scope like any other repo you own. Off by default. The checkout the pipeline runs from stays out of scope. |
| `selfUpdate` | **This machine's config.** `true` lets the pump fast-forward the checkout it runs from after you merge into its default branch, verified and rolled back on failure (see *Self-update* under **Safety rails**). Off by default: then nothing is pulled, and at most once an hour the tick only reads how far that checkout is behind `origin/<default>` (`git ls-remote`, no fetch); behind for 24h, it raises a `live-checkout-behind` fault in the digest, `status`, `doctor` and `overview --json`. |
| `t3Home` | **This machine's config.** T3 Code's home folder, whose worktrees `agentctl t3-worktrees` checks. Defaults to `~/.t3`. |
| `t3WorktreePrune` | **This machine's config.** `false` stops the pump's automatic prune of dead T3 worktrees (every 6 hours, only worktrees at least 24 hours old; see *Leftover T3 worktrees* below). On when unset. |
| `maxWorkers`, `maxConcurrentPlans` | Concurrency limits (5 and 1). Owner settings, see below. |
| `maxPlansPerDay` | Maximum plan launches per UTC day (12). Tasks, filed improvements and plan turns that act on your answered decisions continue after the cap. You can change it without editing this file: see *Owner settings* below. |
| `minFreeMemMb` | Don't launch jobs or heavy commands below this much free RAM. Owner setting. |
| `memPerWorkerMb` | Rough RAM per newly launched worker (500); limits how many workers one pump run starts at once. Owner setting. |
| `staleMinutes`, `launchTimeoutMinutes`, `maxAttempts` | When a job counts as stalled, and how many tries an issue gets before `agent:needs-human`. |
| `maxStackedPerRepo`, `planCooldownHours`, `stackBranch` | Size of the improvement stack, the planning cooldown after a failure, and the stack branch name. |
| `quota.*` | Dashboard URL, weekly reserve kept for you (`reservePct`), 5-hour thresholds, how far ahead of the weekly pace counts as tight (`aheadOfPacePct`), staleness limit. All but the URL are owner settings. |
| `review.*` | Model and effort for the local Codex review fallback, and `proxyUrl`, CLIProxyAPI's URL for it (see *You need*). |
| `prWait.*` | How long to wait for reviewers, the minimum wait, the "quiet" settle time, and the maximum fix rounds. |
| `heavyTimeoutMinutes` | Kill switch for a heavy command that runs too long. |

## Operating it
```
agentctl status          # active jobs, quota, last decision, pipeline faults and repos on hold
agentctl decisions       # open agent:decision questions, numbered like the digest
agentctl overview        # per repo: open PRs, the umbrella and what's stacked in it, the queue, recent work, what needs you
agentctl decide 3 "B"    # record your answer (also: resume#7, owner/repo#7; answer on stdin if omitted)
agentctl tick --dry-run  # what it would launch right now
agentctl repos           # which repos are eligible and why
agentctl local-sync --all --check   # how your checkouts in grindDir compare with origin
agentctl doctor          # check the setup
agentctl t3-worktrees [--json] [--prune]   # T3's leftover thread worktrees; --prune removes the dead ones
agentctl self-update --check   # where the live checkout stands against origin (with selfUpdate on)
agentctl init ~/code     # change the folder that holds your repos (this machine's config)
journalctl --user -u agent-pump -n 50   # pump logs (also ~/.agent-workflow/logs/pump.log)
```
- **`agentctl overview --json`** feeds the quota dashboard's pipeline overview. It's read-only: it doesn't write `state.json`, `decisions.json`, `decisions-index.json` or job records, and doesn't touch GitHub labels or issues. It covers the in-scope repos from the pump's cached discovery, with one batched `gh api graphql` call per run. Its "needs you" list comes from the same function as the digest's (`src/attention.ts`), so the two always agree. Pipeline faults come from `src/faults.ts`, also shared with the digest, under a top-level `pipelineFaults` array that's present only when there's at least one. Neither lists anything for repos in your `exclude` list.
- **State** lives in `~/.agent-workflow/`: job records, clones, worktrees, logs, recorded decisions (`decisions.json`, plus the last digest's numbering in `decisions-index.json`), this machine's `config.json` and `settings.json`, and, in `secrets/`, the webhook URL and CLIProxyAPI's key. It stays bounded: every tick, paused or not, deletes job records that finished more than 30 days ago (keeping active jobs, every failed or stalled attempt that counts toward `maxAttempts`, and any job whose worktree is still on disk), and renames `logs/pump.log` to `pump.log.1` once it's past 1 MiB, replacing the older one. So `overview --days N` above 30 only sees the jobs still on disk.
- **Settings** live in `config.json`: workers, memory floor, stale timeout, stack size cap, quota reserve, and the Codex review model. To change one on this machine only, put it in `~/.agent-workflow/config.json`.
- **Owner settings** override both config files at runtime, without editing either. `agentctl set <name> <n>` (for example `agentctl set maxPlansPerDay 6` or `agentctl set reservePct 15`) validates a whole number and writes it to `~/.agent-workflow/settings.json`. Every `agentctl` command, including the pump's next tick, reads it on top of the config files. `agentctl settings [--json]` shows each value in effect, what the config files say, and how many plans launched today. The quota dashboard's pipeline settings use these two commands. A missing, unreadable or out-of-range entry in the file is ignored, so the config files apply. Tests read the repo's `config.json` only. The settings, all named flat in the file even when `config.json` keeps them under `quota`:

  | Setting | Range | Meaning |
  |---|---|---|
  | `maxPlansPerDay` | 0–100 | Plan launches per UTC day; 0 stops new plans. |
  | `reservePct` | −1000–100 | Share of the weekly Claude limit kept for you (`quota.reservePct`). The pump launches nothing once weekly use reaches 100 minus the reserve, so 0 lets it use the whole week and 100 stops it. A negative reserve plans for more than the week: −250 is a 350% budget, so new improvement ideas are planned until the week is on pace for 350%, and the weekly pace that limits it to 1 worker is 3.5 times as generous. Only the weekly limit itself (100% used) or the 5-hour stop then stops it, and it can use your whole week. That needs a fresh Claude reading: without one (see *No fresh quota reading* above) the reserve isn't checked and filed issues continue with 1 worker. |
  | `maxWorkers` | 0–10 | Agents running at once when quota is normal; 0 launches nothing. |
  | `maxConcurrentPlans` | 0–10 | Planners running at once, within `maxWorkers`. 0 stops all planning, including plan turns that act on your answered decisions; `maxPlansPerDay` 0 stops only new plans. |
  | `fiveHourTightPct` | 0–100 | Claude 5-hour use at which only 1 agent runs (`quota.*`). Ignored while the account reports no 5-hour window. |
  | `aheadOfPacePct` | 0–100 | Points ahead of the weekly pace at which only 1 agent runs (`quota.*`). |
  | `fiveHourStopPct` | 0–100 | Claude 5-hour use at which nothing launches (`quota.*`). Ignored while the account reports no 5-hour window. |
  | `maxStaleMinutes` | 10–1440 | Age at which a quota reading counts as missing, so only 1 agent runs (`quota.*`). |
  | `minFreeMemMb` | 0–8000 | Free RAM below which no agent or heavy command starts. |
  | `memPerWorkerMb` | 100–4000 | RAM each new agent is expected to take; limits how many one pump run starts. |
- **Worker model:** Claude Opus 5.5, effort **high**, no fast mode. To change it, see "Changing the worker model later" above.
- **Leftover T3 worktrees:** each worker thread opens in its own T3 worktree of this repo, because that's T3's default for new threads. Workers don't use it; they work in their own clones. T3 keeps the worktree and its `t3/*` branch for as long as the thread exists, and T3 never archives the pipeline's finished job threads on its own, so they accumulate under `~/.t3/worktrees/` (about 35–40 a day) unless the job rule below removes them. `agentctl t3-worktrees` lists them: those of the checkout the pipeline runs from and of each in-scope repo's checkout (from the pump's cached repo list, so no network) whose path is under `<t3Home>/worktrees/`, each with why it is or isn't removable (`--json` for the same data). It only reads, and opens T3's thread state (`<t3Home>/userdata/statev2.sqlite`) read-only. `agentctl doctor` shows the counts on its `T3 worktrees` line, with ⚠ from 10 removable on, when T3's state can't be read, or when a checkout couldn't be scanned (doctor gives the scan 30 seconds, and each git call in it 5); never ✗. `--prune` removes the removable ones; without it the command changes nothing. The safety rules:
  - It goes by T3's own record of the thread, never by age or path alone. A worktree is removable only when no thread references it any more, or its thread is archived or deleted. An open thread's worktree is kept, settled or not, because T3 may resume it, with one exception: the job rule.
  - **The job rule.** `agentctl job brief` records the T3 worktree its worker runs in as the job's `t3Worktree` (the git toplevel of the worker's cwd, when it is inside `<t3Home>/worktrees/`). An open thread's worktree passes the thread check when every T3 row on its path is settled, at least one job record links to it, and every linked job was finished by its worker (`done`, `failed` or `blocked`; not `stalled`, not still running) 24 hours or more ago. Every other rule still applies. The entry then names the job (`job` in `--json`), and a kept one says which part failed: no job linked (the old rule), a job still running or stalled, a job finished under 24 hours ago, or a row not settled. Right before removal T3's state and the job records are read again: a row no longer settled, a new unsettled row, a job the inventory saw linked whose record is gone or no longer links to it, a job no longer eligible, or job records that can't be read (even one unreadable job file) skip the worktree; an unreadable job file keeps every job-linked worktree at the inventory too. Plan threads settle themselves after a `done` finish; implement threads settle when their PR merges into the stack; a `blocked` or `failed` plan thread stays unsettled until you settle or archive it.
  - Worktrees from before the job rule have no link and aren't backfilled: archive their threads in T3 to let them go, or they stay. If you reopen a job thread whose worktree was pruned, recreate the folder with `git -C <checkout> worktree add <path> origin/<default branch>` (the tree was clean and landed, and the transcript lives in T3). The job link still applies to that path, so while the thread stays settled a later prune removes the restored folder again (once it is clean, landed and past the age floor). Working in the thread unsettles it, which keeps the folder, and so do uncommitted changes in it.
  - The tree must be clean (`git status --untracked-files=all` empty) and its branch landed: in `origin/<default branch>` (as last fetched), or equal to its pushed upstream.
  - The directory must be at least 60 minutes old, in case T3 is still creating its thread, and it can't be the current working directory or a locked worktree.
  - If T3's state can't be read (missing file or table, locked, schema changed), or no thread references any worktree at all, nothing is removable.
  - Removal is `git worktree remove <path>` then `git branch -d <branch>`, never `--force` or `-D`, so git itself still refuses a dirty tree or an unmerged branch. T3's state is read again right before each removal, under the same rules, so a thread restored since the inventory keeps its worktree. Git's state is checked again too: the worktree must still have the same branch (or detached HEAD) checked out, and its HEAD and branch must still be the commit the inventory saw, or the worktree is skipped (it was committed to, reset or switched since). A failure is reported and that worktree skipped.
  - Only `t3/*` branches are deleted. A T3 worktree that has another branch checked out (an `agent/imp-*` branch, or one you switched to) is removed, and its branch kept and reported as kept.
  - `git worktree remove` deletes the worktree's ignored files with it (`node_modules`, build output, a copied `.env`): the clean check doesn't see them, and they don't block removal.
- **Automatic T3 worktree prune:** the pump runs the same inventory and prune on its own, at most every 6 hours, at the end of a tick (under the tick lock, after its passes, so also while paused or after a self-update, never on `agentctl tick --dry-run`). It follows every rule above, and on top of them leaves any worktree younger than 24 hours; `agentctl t3-worktrees --prune` keeps its 60-minute floor. It skips repos your config excludes, even before the pump's cached repo list catches up. The scan gets the same 30-second budget and 5-second git calls as doctor's, and no new removal starts 5 minutes after the first, or 12 minutes after the tick started (with less than 90 seconds left before then, the run waits for the next tick), and its git calls are cut off 2 minutes after that, so the tick stays inside its 15 minutes; what a run didn't reach waits for the next one. With T3's state unreadable it removes nothing and records why. It never fails a tick: an error goes to `pump.log` and is recorded, and the next try waits the full 6 hours. Each removal and failure is logged to `pump.log` as it happens (path and branch only), and each run is kept in `state.json` (`t3Prune`, the last 7 days). The digest's Capacity section then has one line, e.g. `- T3 worktrees: pruned 24 in the last 24h, 71 left`, saying also when some couldn't be removed or T3's state was unreadable; no line when nothing ran. Set `"t3WorktreePrune": false` in `~/.agent-workflow/config.json` to turn it off.

## Files
- `agentctl.ts`, `src/`: the pump and worker helpers (Bun + TypeScript, no runtime deps).
- `playbooks/`: what workers are told to do. `RUNBOOK.md` applies to every job, plus one file per mode.
- `systemd/`, `install.sh`: the timer, the `~/.local/bin/agentctl` wrapper and this machine's config.
- `skills/council/`: the council skill that plan jobs convene. `install.sh` links it into `~/.claude/skills/`.
- `t3/`: the exact T3 schedule prompts, the control-thread bootstrap message, and the message for recreating the webhook.
- `tests/`: unit tests for quota pacing and projection, job selection, the PR review gate (including checks GitHub refused to start), local checkout sync, decisions (parsing, answer expansion, vision recording, digest, plan priority), the overview and its shared "needs you" list, pipeline faults and their thresholds, recording a tick that throws (and clearing it on the next completed one), job finish and the reaper (including a worktree that can't be deleted), the per-job record lock (a heartbeat loop racing a finish or a stall from another process), the pump's tick pass (its early returns and their order, re-selection, launch outcomes, dry runs and saving state, all through fakes), webhook launches and the `state.json` lock, the leftover-worktree sweep, pruning old job records and rotating `pump.log`, the T3 worktree inventory and prune (`agentctl t3-worktrees`), its job rule and the worktree link `job brief` records, and the pump's automatic prune and its digest line, roadmap status badges, this machine's config, the self-exclusion guard, and the suite's own isolation from the live state folder (`bun test`, `bun run typecheck`).
- `breakdown.md`: the video analysis this workflow is based on.
