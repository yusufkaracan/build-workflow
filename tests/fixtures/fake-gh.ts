// A stand-in for the `gh` CLI, just enough of it for `decide` (src/decisions.ts): issue view/list/edit/comment/close and
// search issues, over a JSON file in $FAKE_GH. Comments it posts are the owner's ("o"). `fail` makes that many
// calls of a kind fail first, without doing anything: {"issue close 7": 1}, or {"issue list --label": 1} for the vision
// read. A number that doesn't exist gets the real gh's answer. Every call is logged in the file's `calls`, and also in
// `lockedCalls` when it ran while decisions.json's lock was held, which `decide` must never do.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Issue = { number: number; title: string; body: string; state: string; closedAt?: string; labels: string[]; comments: { author: string; body: string; createdAt?: string }[] };
type Db = { issues: Record<string, Issue>; calls: string[]; lockedCalls?: string[]; fail: Record<string, number> };
const file = join(process.env.FAKE_GH!, "gh.json");
const db = JSON.parse(readFileSync(file, "utf8")) as Db;
const args = process.argv.slice(2);
const call = args.filter((a) => a !== "--repo" && a !== "o/a").slice(0, 3).join(" ");
db.calls.push(call);
if (existsSync(join(process.env.AGENT_HOME!, "decisions.lock"))) (db.lockedCalls ??= []).push(call);
const save = () => writeFileSync(file, JSON.stringify(db));
const stdin = () => readFileSync(0, "utf8");
const flag = (name: string) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const issue = () => db.issues[args[2]] ?? (console.error(`GraphQL: Could not resolve to an issue or pull request with the number of ${args[2]}. (repository.issue)`), save(), process.exit(1));

if (db.fail[call]! > 0) {
  db.fail[call]!--;
  save();
  console.error("HTTP 502: Bad Gateway");
  process.exit(1);
}

const [cmd, sub] = args;
if (cmd === "search") console.log("[]");
else if (cmd === "issue" && sub === "list") {
  console.log(JSON.stringify(Object.values(db.issues).filter((i) => i.labels.includes("agent:vision")).map((i) => ({ number: i.number, body: i.body }))));
} else if (cmd === "issue" && sub === "view") {
  const i = issue();
  console.log(JSON.stringify({ ...i, url: "", labels: i.labels.map((name) => ({ name })), comments: i.comments.map((c) => ({ author: { login: c.author }, body: c.body, createdAt: c.createdAt ?? "" })) }));
} else if (cmd === "issue" && sub === "comment") issue().comments.push({ author: "o", body: stdin(), createdAt: new Date().toISOString() });
else if (cmd === "issue" && sub === "edit") {
  const i = issue();
  if (args.includes("--body-file")) i.body = stdin();
  i.labels = [...i.labels.filter((l) => !flag("--remove-label").includes(l)), ...flag("--add-label")];
} else if (cmd === "issue" && sub === "close") Object.assign(issue(), { state: "CLOSED", closedAt: new Date().toISOString() });
else {
  console.error(`fake gh: unsupported ${args.join(" ")}`);
  save();
  process.exit(1);
}
save();
