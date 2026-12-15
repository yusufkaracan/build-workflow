Maintenance task. T3 keeps its own copy of each schedule's prompt, made when the schedule was created, so a prompt changed in this repo isn't live until that copy is updated. Bring the two schedules "Agent job" and "Agent digest" in line with this repo. Do these steps in order and nothing else. Never print a webhook URL.

1. Read `t3/agent-job-prompt.md` and `t3/digest-prompt.md` in this repo.
2. Call `list_scheduled_tasks` and note the scheduledTaskId of the task titled "Agent job" and of the one titled "Agent digest". If several tasks share one of these titles, change none of them: list their ids and whether each is enabled in your reply, so the owner can say which to keep.
3. For each of the two that exists once (but see step 4 first), call `schedule_task` with its `scheduledTaskId` and only these fields. That updates it in place, so its model, its time of day and the webhook URL stay as they are.
   - prompt: the full contents of its file from step 1, verbatim. In the "Agent job" prompt keep the `{{body.job_id}}` placeholder exactly as written.
   - enabled: true, only if it is switched off.
   - schedule: {"type": "fixed_time", "timeOfDay": "09:00"}, only for "Agent digest" and only if its schedule isn't of type `fixed_time`.
4. If "Agent job" exists but its schedule isn't of type `webhook`, don't update it in step 3: follow `t3/recreate-agent-job.md` instead, since only a new webhook schedule gives a URL.
5. If one is missing, create it as `t3/control-thread-bootstrap.md` says: steps 2 and 3 for "Agent job" (with its new webhook URL written to the file, never printed), step 4 for "Agent digest".
6. Whatever you changed, run `agentctl doctor` and look at two lines. Follow `t3/recreate-agent-job.md` if `webhook URL configured` shows ✗ (T3 gives a URL only when it creates the schedule, so one that was never saved can't be looked up), or if `webhook accepting launches` shows ✗ with `HTTP 404` (T3 no longer knows that URL). Then run `agentctl doctor` again. Don't recreate anything for another error there, which may pass by itself, nor when several tasks are titled "Agent job": just report it.
7. Reply with both scheduledTaskIds, what you changed on each, the digest's next run time and those two lines from the last `agentctl doctor`. The pump checks the schedules on its next run (at most 10 minutes), and its warning then clears by itself.
