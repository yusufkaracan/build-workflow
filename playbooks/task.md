# Mode: task (implement an issue the owner approved)

The owner labeled {{REPO}}#{{ISSUE}} `agent:ready`. Deliver a PR into `{{DEFAULT_BRANCH}}` that is ready to merge. **You never merge it**; the owner does.

1. **Read the issue and every comment:** `gh issue view {{ISSUE}} --repo {{REPO}} --comments`.
   - Check whether an agent PR already exists: `gh pr list --repo {{REPO}} --head agent/task-{{ISSUE}} --state open`. If one does, this is a follow-up (the owner re-added `agent:ready` to an issue in `agent:review`): continue on that branch and address the owner's newer comments, on the issue and on the PR (`gh pr view <n> --repo {{REPO}} --comments`).
2. **Workspace:** run `agentctl workspace {{JOB_ID}}`. The branch is `agent/task-{{ISSUE}}`, based on `origin/{{DEFAULT_BRANCH}}`.
3. **Comment on the issue** with one line starting with 🤖, saying an agent has started (include the job id).
4. **Implement, test and verify**, following the runbook.
5. **Push and open (or update) the PR.**
   - Base is `{{DEFAULT_BRANCH}}`. Title is `<type>: <summary>`.
   - Body covers:
     - what and why
     - how you verified it, with the exact commands and results
     - risks and rollback
     - `Closes #{{ISSUE}}`
   - Then call `link_pull_request`.
6. **Reviews and CI:** follow the runbook's Review section exactly, using `agentctl pr-wait --job {{JOB_ID}} {{REPO}} <pr>` with base `origin/{{DEFAULT_BRANCH}}`. Wait for every reviewer before you change anything, fix all findings in one round per push, and finish on a complete pr-wait (`complete-ci-blocked` counts once your local runs of the blocked suites pass). If CI fails for reasons unrelated to your change, say so in the PR.
7. Don't merge. The owner merges task PRs.
8. **Hand off:**
   - Run `gh issue edit {{ISSUE}} --repo {{REPO}} --add-label agent:review --remove-label agent:working --remove-label agent:ready`.
   - The issue then has `agent:review` only. To ask for changes, the owner comments and adds `agent:ready` again, which launches a follow-up job on this PR (step 1).
   - Comment on the issue (starting with 🤖) with the PR link and a two-line summary.
9. **Finish:** `agentctl job finish {{JOB_ID}} --status done --summary "PR #<n>: <title>"`.

If the request is ambiguous, infeasible here, or needs something only the owner has, take the needs-human path.
