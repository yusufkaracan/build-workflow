#!/usr/bin/env bun
// agentctl: the build-workflow agent pipeline. See README.md.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { AGENT_HOME, configValue, initMachineConfig, insideStateFolder, isOwnerSetting, loadConfig, OWNER_SETTINGS, parseOwnerSetting, PATHS, readConfig, readOwnerSettings, REPO_ROOT, writeOwnerSetting } from "./src/config";
import { runDigest } from "./src/digest";
import { doctorExitCode, readCiBlockedStrict, realDoctorIO, renderChecks, runDoctor } from "./src/doctor";
import { decide, isExcluded, openDecisions, renderDecisions, resolveRef, saveIndex } from "./src/decisions";
import { ensureLabels, LABELS_VERSION } from "./src/github";
import { heavy, review } from "./src/helpers";
import { syncLocalCheckout } from "./src/localsync";
import { collectOverview } from "./src/overview";
import { prWait } from "./src/prwait";
import { councilCheck } from "./src/council";
import { activeJobs, beat, brief, describe, finish, kick } from "./src/jobs";
import { readWebhook, tick } from "./src/pump";
import { describeProjection, fetchQuota, projectWeek } from "./src/quota";
import { allRepos, findRepo } from "./src/repos";
import { clearSelfUpdate, describeSelfUpdate, detect, realSelfUpdateIO, short } from "./src/selfupdate";
import { run } from "./src/sh";
import { localSignals, signalLines, tickLine } from "./src/status";
import { ensureUmbrella, mergeIntoStack, prepareJobWorkspace, prepareStack, pushSync, StackBlocked, syncWorktree } from "./src/stack";
import { inventoryT3Worktrees, pruneT3Worktrees, realT3WorktreeIO, renderT3Inventory } from "./src/t3worktrees";
import { activeWebhookError, dayKey, describeWebhookError, ensureDirs, listJobs, loadJob, editState, loadState, readJson, type JobStatus } from "./src/store";

const HELP = `agentctl — always-on agent pipeline for the repos in your repos folder (grindDir)

Pipeline (run by the agent-pump systemd timer):
  tick [--dry-run]            decide and launch jobs now (dry run: show what it would launch)
  kick                        run a tick soon (used by workers when they finish)
  status                      current jobs, quota, last decision
  digest [--hours N]          markdown summary for the owner, since the last one (at least 24h, at most 7 days).
                              With --hours it covers the last N and doesn't count as the daily one
  overview [--json] [--days N]   per-repo state of the pipeline and what needs you (read-only; used by the
                              quota dashboard). Recently resolved work covers the last N days (default 7)
  decisions                   open agent:decision questions, numbered like the digest
  decide <ref> [answer]       record your answer (ref: digest number, repo#n or owner/repo#n;
                              answer from stdin if omitted). Posts it on the issue, records it in the
                              vision issue's "Owner decisions", unblocks what waited on it, closes it
  pause | resume              stop/start launching new jobs (running jobs continue)
  self-update [--check|--clear]   the live checkout's opt-in self-update ("selfUpdate" in this machine's config):
                              its state; --check fetches and shows where it stands against origin (changes
                              nothing else); --clear releases a held update so launches go on with the current code
                              (waits up to 30 s for a running tick; exits 1 if it's still running)
  repos [--refresh]           which repos are eligible and why
  local-sync <repo|--all> [--check]   push/fast-forward your checkouts in grindDir to match origin
  labels <owner/repo|--all>   create the agent:* labels in repos
  doctor                      check the setup
  t3-worktrees [--json] [--prune]   the worktrees T3 Code made for its threads, checked against T3's own thread
                              state (read-only); --prune removes those no open thread uses (or whose settled
                              thread's jobs all finished 24h+ ago) that are clean, landed and over 60 min old
                              (git worktree remove, then git branch -d; never forced)
  init [folder]               set the folder that holds your repo checkouts, in this machine's config
                              (~/.agent-workflow/config.json: grindDir, owners, exclude). install.sh runs it
  settings [--json]           owner settings that override config.json (used by the quota dashboard)
  set <name> <value>          change one, e.g. \`set maxPlansPerDay 6\` or \`set reservePct 15\`; the next tick uses it

Used by worker agents:
  job brief <id>              claim the job and print its instructions
  job beat <id> [note]        heartbeat (prints STOP if the job was cancelled)
  job finish <id> --status done|blocked|failed --summary "..." [--filed N[,N...]] [--decisions N[,N...]]
  job show <id> | job list
  workspace <id>              sync + conflict-check the stack (plan/implement), then create the job's worktree; prints JSON
  stack prepare <repo>        create/sync the improvement branch; prints JSON status
  stack sync <id>             conflict helper: merge default into the stack in a worktree
  stack push-sync <id>        push the resolved merge to the stack branch
  stack merge <repo> <pr>     squash-merge an agent/imp-* PR into the stack (nothing else)
  stack pr <repo>             create/refresh the umbrella PR into the default branch
  heavy [--job ID] -- <cmd>   run a memory-heavy command under the machine-wide lock (exit = the command's;
                              124 = it hit heavyTimeoutMinutes; 75 = gave up waiting for the lock, which is
                              heavyTimeoutMinutes + 15 min; 76 = STOP: the job was finished or stopped)
  pr-wait [--job ID] <repo> <pr>   wait for ALL checks and code reviews to finish; prints every finding
  review [--job ID] --base <ref>   independent Codex review of the current worktree
  council-check <id>          plan jobs: may the council convene now? (fresh quota + free RAM; exit 0 = COUNCIL_OK;
                              exit 3 = COUNCIL_UNAVAILABLE, NO_NEW_IDEAS or STOP)
`;

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const bool = (name: string) => {
  const i = args.indexOf(name);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
};
const json = (v: unknown) => console.log(JSON.stringify(v, null, 2));
const die = (msg: string, code = 1): never => {
  console.error(msg);
  process.exit(code);
};

async function main() {
  const [cmd, sub, ...rest] = args;
  if (cmd === undefined || cmd === "help" || cmd === "--help") return console.log(HELP);
  // An agent working on build-workflow itself has its own copy of this file in its clone or worktree, inside the
  // state folder. That copy must not run the live pipeline: it would launch jobs or change state with untested code.
  if (insideStateFolder())
    die(`refusing: this agentctl (${REPO_ROOT}) is an agent's copy inside ${AGENT_HOME}, the live pipeline's state folder. Use the installed \`agentctl\`, or try this copy on a scratch state folder: AGENT_HOME=$(mktemp -d) bun agentctl.ts ...`);
  ensureDirs();
  // These two run before this machine is configured: one writes its config, the other says what's missing.
  if (cmd === "init") {
    const c = initMachineConfig(sub);
    console.log(`${PATHS.machineConfig}\n  grindDir  ${c.grindDir ?? "(from config.json)"}\n  owners    ${(c.owners as string[]).join(", ")}\n  exclude   ${(c.exclude as string[]).join(", ") || "(none)"}`);
    return;
  }
  if (cmd === "doctor") return doctor();
  // Loads the config itself, so a tick that can't still records its pass and its failure.
  if (cmd === "tick") return tick({ dryRun: bool("--dry-run") });
  const cfg = loadConfig();
  switch (cmd) {
    case "kick":
      kick();
      return console.log("kicked");
    case "pause":
      writeFileSync(PATHS.paused, new Date().toISOString());
      return console.log("paused: no new jobs will launch (running jobs continue). `agentctl resume` to restart.");
    case "resume":
      rmSync(PATHS.paused, { force: true });
      kick();
      return console.log("resumed");
    case "status": {
      const s = readJson<Record<string, any>>(PATHS.status, {});
      const q = await fetchQuota(cfg);
      const hook = readWebhook();
      const state = loadState();
      const hookErr = activeWebhookError(state, hook);
      const hookText = !hook ? "MISSING" : hookErr ? `REFUSING LAUNCHES (${describeWebhookError(hookErr)}; recreate it: t3/recreate-agent-job.md)` : "configured";
      console.log(`paused: ${existsSync(PATHS.paused)} · webhook: ${hookText} · quota: ${q.state} — ${q.detail}`);
      const su = describeSelfUpdate(cfg, state.selfUpdate);
      // While it's off, only a kept record that needs the owner (an interrupted update, a failed rollback) is shown.
      if (cfg.selfUpdate || su.status !== "ok") console.log(`self-update: ${su.status === "ok" ? "" : su.status === "fail" ? "FAILED, " : "⚠ "}${su.detail}`);
      console.log(`weekly projection: ${describeProjection(projectWeek(q, Date.now()), q.week?.budget)}`);
      // Local files only, like doctor: the digest's faults (but self-update, shown above) and local holds.
      const jobs = listJobs();
      const signals = localSignals({ status: () => s, state, jobs: () => jobs, ciBlocked: () => readCiBlockedStrict(), now: Date.now(), excluded: (repo) => isExcluded(cfg, repo) });
      console.log(tickLine(s, signals.faults));
      for (const l of signalLines(signals)) console.log(l);
      const act = activeJobs();
      console.log(`active jobs (${act.length}):`);
      for (const j of act) console.log(`  ${describe(j)}`);
      const recent = jobs.filter((j) => j.finishedAt).slice(-8);
      if (recent.length) console.log("recent:");
      for (const j of recent) console.log(`  ${describe(j)}`);
      return;
    }
    case "self-update": {
      if (bool("--clear")) {
        // Under the tick lock, so a running tick can't undo the release from its older copy of the state.
        const r = await clearSelfUpdate(cfg);
        if (!r.ok) die(r.message);
        return console.log(r.message);
      }
      if (bool("--check")) {
        // Read-only but for `git fetch`: no hold, no merge, nothing saved.
        const d = await detect(realSelfUpdateIO(() => {}));
        if (d.relation === "off-branch") return console.log(`${REPO_ROOT}: on ${d.branch}, not ${d.defaultBranch}; a tick would skip the update`);
        const would = d.relation === "behind"
          ? d.dirty ? `skip the update to ${short(d.target)}: tracked changes in the checkout` : `hold launches until no jobs are active, then fast-forward ${short(d.head)}..${short(d.target)} and verify`
          : d.relation === "diverged" ? `skip the update to ${short(d.target)}: history diverged, no fast-forward possible` : "do nothing";
        console.log(`${REPO_ROOT}: ${d.relation} (HEAD ${short(d.head)}, origin/${d.defaultBranch} ${short(d.target)}${d.dirty ? ", tracked changes" : ""}${d.fetchError ? `, fetch failed: ${d.fetchError}` : ""})`);
        return console.log(`a tick with "selfUpdate": true would ${would}${cfg.selfUpdate ? "" : ` (selfUpdate is off, so it does nothing)`}`);
      }
      const su = describeSelfUpdate(cfg, loadState().selfUpdate);
      return console.log(`${{ ok: "✓", warn: "⚠", fail: "✗" }[su.status]} ${su.detail}`);
    }
    case "decisions": {
      const list = openDecisions(cfg);
      saveIndex(list);
      return console.log(renderDecisions(list).join("\n"));
    }
    case "decide": {
      if (!sub) die("usage: agentctl decide <digest number|repo#n|owner/repo#n> [answer]   (answer from stdin if omitted)");
      const answer = rest.length ? rest.join(" ") : await Bun.stdin.text();
      const known = editState((state) => allRepos(cfg, state).map((r) => r.slug));
      const { repo, number } = resolveRef(cfg, sub!, known);
      const r = decide(cfg, repo, number, answer, { postAnswer: true, via: "in the agent digest thread" });
      console.log(`recorded ${r.ref}: ${r.question}\n  → ${r.answer}`);
      console.log(r.vision ? `  vision issue #${r.vision} updated (Owner decisions)` : `  ${r.note}`);
      if (r.unblocked.length) console.log(`  unblocked: ${r.unblocked.map((n) => `#${n}`).join(", ")}`);
      console.log("  the issue is closed; this repo gets the next improvement turn");
      return;
    }
    case "digest": {
      const hours = flag("--hours");
      return runDigest(cfg, hours === undefined ? undefined : Number(hours));
    }
    case "overview": {
      const days = Number(flag("--days") ?? 7);
      const o = collectOverview(cfg, Number.isFinite(days) && days > 0 ? days : 7);
      if (bool("--json")) return console.log(JSON.stringify(o));
      const faults = o.pipelineFaults ?? [];
      console.log(`${faults.length + o.attention.length} item(s) need you${o.github.available ? "" : " (GitHub unavailable: local items only)"}`);
      for (const f of faults) console.log(`  ${"pipeline".padEnd(14)} ${f.title}: ${f.detail}\n${" ".repeat(17)}→ ${f.action}`);
      for (const a of o.attention) console.log(`  ${a.kind.padEnd(14)} ${a.repo}${a.number ? `#${a.number}` : ""}  ${a.title}\n${" ".repeat(17)}→ ${a.action}`);
      for (const r of o.repos) {
        const n = (k: keyof typeof r.issues) => r.issues[k].length;
        console.log(`${r.available ? "" : "? "}${r.slug.padEnd(45)} PRs ${r.openPrCount} · stacked ${r.stackedPrs.length} · queued ${n("queued")} · working ${n("working")} · blocked ${n("blocked")} · resolved ${r.resolved.issues.length} · jobs ${r.jobs.active.length}${r.hold ? `  (${r.hold})` : ""}`);
      }
      return;
    }
    case "repos": {
      const repos = editState((state) => allRepos(cfg, state, bool("--refresh")));
      for (const r of repos) console.log(`${r.eligible ? "✓" : "✗"} ${r.slug.padEnd(45)} ${r.eligible ? `default=${r.defaultBranch}${r.hasWorkflows ? " ci" : ""}` : r.reason}`);
      return;
    }
    case "labels":
      return editState((state) => {
        const targets = sub === "--all" ? allRepos(cfg, state).filter((r) => r.eligible).map((r) => r.slug) : sub ? [sub] : die("usage: agentctl labels <owner/repo|--all>");
        for (const t of targets) {
          // Recorded only when every label is in place, so the pump's next launch there retries a failed setup.
          const failed = ensureLabels(t);
          if (failed) {
            console.error(`labels failed: ${t}: ${failed}`);
            process.exitCode = 1;
            continue;
          }
          (state.repos[t] ??= {}).labelsVersion = LABELS_VERSION;
          console.log(`labels ok: ${t}`);
        }
      });
    case "job":
      return jobCmd(sub, rest);
    case "workspace": {
      const job = loadJob(sub ?? "") ?? die(`unknown job ${sub}`);
      try {
        return json(prepareJobWorkspace(job, cfg));
      } catch (e) {
        if (e instanceof StackBlocked) die(`${e.code}: ${e.message}`, 4);
        throw e;
      }
    }
    case "local-sync": {
      const check = bool("--check");
      return editState((state) => {
        const repos = allRepos(cfg, state).filter((r) => r.eligible && (sub === "--all" || r.slug.toLowerCase() === (sub ?? "").toLowerCase()));
        if (!repos.length) die("usage: agentctl local-sync <owner/repo|--all> [--check]");
        for (const r of repos) {
          const res = syncLocalCheckout(r, cfg, check);
          if (!check) (state.repos[r.slug] ??= {}).localSync = { status: res.status, detail: res.detail, at: new Date().toISOString() };
          console.log(`${res.status.padEnd(12)} ${r.slug.padEnd(45)} ${res.detail}`);
        }
      });
    }
    case "stack":
      return stackCmd(sub, rest);
    case "heavy": {
      const job = flag("--job");
      const i = args.indexOf("--");
      return process.exit(await heavy(job, i >= 0 ? args.slice(i + 1) : [], cfg));
    }
    case "pr-wait":
    case "ci-wait": {
      const job = flag("--job");
      const [, repo, pr] = args;
      if (!repo || !pr) die("usage: agentctl pr-wait [--job ID] <owner/repo> <pr>");
      return process.exit(await prWait(job, repo, Number(pr), cfg));
    }
    case "review": {
      const job = flag("--job");
      const base = flag("--base") ?? die("usage: agentctl review [--job ID] --base <ref>");
      return process.exit(await review(job, base, cfg));
    }
    case "t3-worktrees": {
      const asJson = bool("--json");
      const prune = bool("--prune");
      // The pump's cached repo list only: no discovery (network) and no state.json write.
      const io = realT3WorktreeIO(cfg, loadState().repoCache?.repos ?? []);
      const inv = inventoryT3Worktrees(io);
      const pruned = prune ? pruneT3Worktrees(inv, io) : undefined;
      if (asJson) return json(pruned ? { ...inv, pruned } : inv);
      return console.log(renderT3Inventory(inv, pruned));
    }
    case "settings": {
      const s = settingsView();
      if (bool("--json")) return json(s);
      for (const [name, v] of Object.entries(s.settings))
        console.log(`${name} = ${v.value}${v.overridden ? ` (config.json: ${v.configValue})` : ""}  ${v.describe}, ${v.min}-${v.max}`);
      return console.log(`plans launched today (${s.day} UTC): ${s.plansToday}`);
    }
    case "set": {
      const name = sub ?? die("usage: agentctl set <name> <value>");
      if (!isOwnerSetting(name)) die(`unknown setting: ${name} (settings: ${Object.keys(OWNER_SETTINGS).join(", ")})`);
      const value = parseOwnerSetting(name as keyof typeof OWNER_SETTINGS, rest[0]);
      if (typeof value === "string") die(value);
      // The rewrite keeps only valid entries: name each other one it drops (on stderr, so stdout stays JSON).
      const { dropped } = writeOwnerSetting(name as keyof typeof OWNER_SETTINGS, value as number);
      for (const e of dropped) console.error(`dropped from ${PATHS.settings}: ${e}`);
      return json(settingsView());
    }
    case "council-check": {
      const c = await councilCheck(sub ?? die("usage: agentctl council-check <job-id>"), cfg);
      console.log(c.text);
      return process.exit(c.ok ? 0 : 3);
    }
    default:
      die(`unknown command: ${cmd}\n\n${HELP}`);
  }

  function settingsView() {
    const base = readConfig(undefined, null);
    const owner = readOwnerSettings();
    const day = dayKey();
    const settings = Object.fromEntries(
      Object.entries(OWNER_SETTINGS).map(([name, meta]) => {
        const key = name as keyof typeof OWNER_SETTINGS;
        const { min, max, describe } = meta;
        return [name, { value: owner[key] ?? configValue(base, key), configValue: configValue(base, key), overridden: owner[key] !== undefined, min, max, describe }];
      }),
    );
    return { version: 1, settings, day, plansToday: loadState().plansByDay[day] ?? 0 };
  }

  function jobCmd(sub: string | undefined, rest: string[]) {
    const id = rest[0];
    switch (sub) {
      case "brief": {
        const b = brief(id ?? "", cfg);
        console.log(b.text);
        return process.exit(b.ok ? 0 : 2);
      }
      case "beat": {
        const b = beat(id ?? "", rest.slice(1).join(" ") || undefined);
        console.log(b.text);
        return process.exit(b.ok ? 0 : 3);
      }
      case "finish": {
        const status = (flag("--status") ?? die("--status done|blocked|failed is required")) as JobStatus;
        if (!["done", "blocked", "failed"].includes(status)) die("--status must be done, blocked or failed");
        const summary = flag("--summary") ?? "";
        const nums = (v?: string) => (v ?? "").split(/[\s,]+/).map((x) => Number(x.replace(/^#/, ""))).filter((n) => Number.isInteger(n) && n > 0);
        const filed = nums(flag("--filed"));
        const handled = nums(flag("--decisions"));
        return console.log(finish(args[2] ?? "", status, summary, cfg, filed, handled));
      }
      case "show":
        return json(loadJob(id ?? "") ?? die(`unknown job ${id}`));
      case "list":
        for (const j of listJobs()) console.log(describe(j));
        return;
      default:
        die("usage: agentctl job brief|beat|finish|show|list ...");
    }
  }

  function stackCmd(sub: string | undefined, rest: string[]) {
    const defaultBranchOf = (repo: string) => {
      const info = editState((state) => findRepo(cfg, state, repo));
      return info?.defaultBranch ?? die(`unknown repo ${repo} (not an eligible repo in ${cfg.grindDir})`);
    };
    switch (sub) {
      case "prepare":
        return json(prepareStack(rest[0] ?? die("repo required"), defaultBranchOf(rest[0]), cfg));
      case "pr":
        return json(ensureUmbrella(rest[0] ?? die("repo required"), defaultBranchOf(rest[0]), cfg));
      case "merge":
        return console.log(mergeIntoStack(rest[0] ?? die("repo required"), Number(rest[1] ?? die("pr required")), cfg));
      case "sync":
        return json(syncWorktree(loadJob(rest[0] ?? "") ?? die("unknown job"), cfg));
      case "push-sync":
        return console.log(pushSync(loadJob(rest[0] ?? "") ?? die("unknown job"), cfg));
      default:
        die("usage: agentctl stack prepare|pr|merge|sync|push-sync ...");
    }
  }

  async function doctor() {
    const checks = await runDoctor(realDoctorIO);
    console.log(renderChecks(checks));
    process.exitCode = doctorExitCode(checks);
  }
}

main().catch((e) => die(`agentctl: ${(e as Error).message}`));
