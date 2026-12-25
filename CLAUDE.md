# @xeplr/workflow-engine — map

The free workflow engine: runs, steps (= `@xeplr/actions` actions), arrows/conditions, parallel
paths, waits, tasks/approvals, triggers. No HTTP — `@xeplr/workflow-api` adds the routes; hosts
(BI, CLI apps) embed both. It has NO clock of its own: scheduling and due work go through
`@xeplr/jobs`, reached only through functions the host passes in.

## Where things are
- `index.js` — `startEngine(config)` (connect, migrate, register actions, wire host hooks, keep the due job), `resumeByKey()`, `embedRequiredEnv` (`DB_WORKFLOW`), `callbackRequiredEnv` (`WORKFLOW_PUBLIC_URL`), `MIGRATIONS_DIR`, `TENANT_MIGRATIONS_DIR`; re-exports every lib below
- `lib/workflowRunner.js` — the run loop: `startRun()`, `walk()`, `routeAfterStep()`, `buildContext()`, `stepInput()`/`resolveTyped()`, paths/splits/`meet()`, `keepLimit()` (a waiting step's `output.tooLongAt` → its key's `wakeAt` + `{ tooLong: true }`: "If it takes longer than" for any step that waits), `campaignRunOf()` (the top run of a fan-out → `system.campaignRunId` for every step), fan-out (`limit` working at once: `startNextQueued` from `afterRunFinished` and `afterRunParked` — a waiting child gives its place up once, `slotGivenUp`), `underLease()` (lease heartbeat), `resumeByKey()`, `recoverRun()`, `cancelRun()`, `retryRun()`, `pollStep()`, `runCheck()`, `resolveParams()`/`collectParams()`, `setConnectionResolver()`, `withConnections()` (a step's input with its saved connection resolved, for workflow-api's sample/try)
- `lib/flows.js` — the facade the API's `/flows` routes call: `listFlows`, `createFlow`, `putFlow`, `publishFlow`, `startFlowRun`, `getRun`, `submitRun`, `listRuns`, `listWaiting`, `validateFlow()`, `toStepRows()`, `whenToCondition()`
- `lib/cases.js` — a record going through a workflow (`workflow_cases`, 0029): `start({ subjectType, subjectId, flowKey })` (one open case per record + flow; the case rides on the run as `triggerData.case`, read by steps as `{case.*}`), `runChanged(runId)` (called by the runner's `settleRun`/`finishRun` → current steps, status), `forSubject`/`get` (with `outcome`: last approval's decision + answers, or `stopped`), `list` (the board), `withdraw(caseId, { reason }, { user, admin })` (owner takes it back → `cancelRun(..., { withdrawn })`)
- `lib/scopes.js` — default (`'*'`) and per-tenant copies of one key: `mostSpecific(rows)` (plant → client → `*`), `levelOf`, `columnsFor(level)`; flows' `loadFlow`/`loadRunnable` (runs follow the most specific PUBLISHED one), `flowToEdit` (edit at a deeper level = copy now, as a draft), `resetFlow` (retire the copy: key cleared, runs on it go on)
- `lib/triggers.js` — trigger kinds registry (`registerTrigger`, `catalog`, `validate`), `fire()`, `emit()`, `checkWatches()`, `windowFor(period, at, zone)`, `isOn()`
- `lib/hooks.js` — `receive(hookId, body, headers, mt)` (public address → `triggers.fire`; 404/401/403/400/409; `mt` = the address's mtId1–4 → `addressIds()` (400 `HOOK_MT`) → `triggerData.mt` = `{trigger.mt}`, values only, never tenancy; kept by `runAgain`), `registerHookSource(fn)` (host: id → `{ workflowKey|workflowId, apiKey?, secret?|secretHash?, enabled, data }`), `checkCaller()` (apiKey → `X-Api-Key` + `X-Api-Secret`, both compared, 401 not saying which; else `X-Hook-Secret`), `runAgain(runId)` (a hook run again, new run, source asked afresh), `newHookId()`, `newApiKey()`, `newApiSecret()`, `hashSecret()` (SHA-256 hex); trigger kind `hook` (in `triggers.js`) mints `hookId` on save
- `lib/kept.js` — `keepWorkflow(def, { mt, everyTenant })`: a host's fixed workflow by `key`, made/published/kept as described (canonical compare: jsonb reorders keys, nested nulls = absent); approval/wait/screen-show steps are `kind: 'wait'`; `everyTenant` writes the `'*'` default unscoped
- `lib/schedules.js` — jobs as the clock: `specFor(workflow)` (`incremental: 'period'` for `since-last-success`), `workflow-scheduled` (`since-last-success`: window from the job's `input.window`, `system.handOff()` BEFORE `fire`, `triggerData.job.reportsBack`; every run gets `triggerData.job`), `sync()`/`syncLater()` (called from `models/Workflow.js` after writes, after commit), `keepDueJob()`, `DUE_JOB` (`workflow-due`, `* * * * *`, system), `jobActions` = `workflow-scheduled` + `workflow-due`
- `lib/jobs.js` — host hooks `setJobStarter()`/`jobStarter()`, `setScheduleKeeper()`/`scheduleKeeper()`, `setJobFinisher()`/`jobFinisher()` (`startEngine` `finishJob` = jobs' `finishHandedOff`); `runEnded(runId, status, error)` (called by the runner's `finishRun`: a run whose `triggerData.job.reportsBack` tells its job, once; a failed report is logged, never thrown); `jobFinished(report)` (jobs' `onFinish` → resume the job-run step, fire `job` triggers), `nextJobCall()`
- `lib/recovery.js` — `sweep()`: stale runs, expired waits, `tasks.sweepDue`/`sweepNudges`, `waits.wakeDue`, `triggers.checkWatches` (run by the `workflow-due` job)
- `lib/tasks.js` — inbox and approvals: `listMine` (urgent first; each task with `urgent` and `subject` { caseId, type, id } from its run's case; a task carries its approval's `urgent` and `emailTemplate`, 0031), `claim`, `release`, `answer`, `answerApproval`, `reassign`, `afterPark`, `sweepDue`, `sweepNudges`, `setTaskHook()` (host's `onTask`)
- `lib/notices.js` — every message as a row (`workflow_notices`): `queue`, `sweep` (delivers via host `deliverNotice`, retries, holds, drops), `list`, `retry`; `setDeliver`
- `lib/waits.js` (`wakeDue`), `lib/conditions.js` (arrow `when` → condition, `compileJoin`), `lib/versions.js` (`pinVersion`, `stepsForRun`), `lib/stepReport.js` (`open()` → `onProgress`/`log`/`signal`, `abortRun()`), `lib/envExposed.js` (env names a step may read), `lib/actionCatalog.js` (`registerAll()`: `WANTED` builtins incl. `emailResults` (Email results, actions 2.32+), `notify` + its senders `notifySlack`, `notifyEmail`, `notifyApi`, `notifyAction`, `notifyWhatsapp`, `notifyDatabase` (event `notify` → registered, never in `catalog()`; skipped when the installed actions lacks one), `LOCAL`, `HIDDEN`, `JOB_ONLY`)
- `lib/actions/` — engine-own actions: `approval`, `decide`, `job-run`, `remember`/memory, `wait`, `screen-show`, `workflow-poll` (hidden)
- `lib/db.js` — `connectDb()` (secondary connection, `bind:false`), `model(name)`; `db/xcfgSetup.js` — `xeplr_configs` meta store
- `models/` — Workflow, WorkflowStep, WorkflowRun, WorkflowStepRun, WorkflowRunPath/Split/Arrival/Edge, WorkflowTask, WorkflowResumeKey, WorkflowTriggerState, WorkflowMemory, WorkflowVersion, Company, Workspace
- `migrations/` (SQL, workflow DB), `migrations-tenants/` (standalone companies/workspaces)

## Flow
- Start: `flows.startFlowRun()` or `triggers.fire()` → `workflowRunner.startRun()` → `walk()` under `underLease()` → each step: `stepInput()` → `actions.runAction()` with `system.{onProgress,log,signal}` → `routeAfterStep()` (conditions, split/meet) → park (wait/task/job-run) or finish.
- Schedule: save Workflow → `models/Workflow.js` hook → `schedules.syncLater()` → host `keepSchedule(workflowId, specFor())` → a job with action `workflow-scheduled` → jobs runs it → `triggers.fire(w, {kind:'schedule', dueAt, window})`.
- Due work: `startEngine` → `keepDueJob()` (system job) → every minute jobs runs `workflow-due` → `recovery.sweep()`.
- Job steps: `job-run` → host `startJob` (or `jobsUrl` HTTP) → parked → host passes jobs' `onFinish` to `jobFinished()` → step resumed.
- Resume: host route → `resumeByKey(key, output)` → runner continues.

## To change X, edit Y
- A new engine step → `lib/actions/<name>.js` + add to `LOCAL` in `lib/actionCatalog.js`
- Offer/hide an `@xeplr/actions` builtin as a step → `lib/actionCatalog.js` → `WANTED` / `HIDDEN`
- A new trigger kind → `lib/triggers.js` → `registerTrigger()` (or host calls it)
- What a public hook call does / its refusals → `lib/hooks.js` → `receive()`; the route is `@xeplr/workflow-api`'s
- Schedule → job mapping (name, inputs, timezone, incremental) → `lib/schedules.js` → `specFor()`
- "Since the last successful run" → `lib/triggers.js` (`SINCE_LAST_SUCCESS`, refused on save without `jobFinisher()`), `lib/schedules.js` (`scheduledAction`), `lib/jobs.js` (`runEnded`), `workflowRunner.finishRun`
- What the due sweep does → `lib/recovery.js` → `sweep()`
- Arrow conditions / joins → `lib/conditions.js`; flow validation → `lib/flows.js` → `validateFlow()`
- Step input templating / typed values → `lib/workflowRunner.js` → `buildContext()`, `resolveTyped()`
- Approvals, reminders, escalation → `lib/tasks.js`
- Who a case step is for (`assign`, host `resolveAssignees`), its due date (`leadTime`), all / in turn → `lib/tasks.js` (`afterPark`, `finishPart`); `doneWhen` / `needs` → `lib/flows.js` (`checkDone`, `validateFlow`, `caseSettingsOf`)
- How a message is delivered, retried, held or dropped → `lib/notices.js`
- Lease timing → `startEngine({lease})` → `workflowRunner.setLeaseTiming()`
- New table/column → new `migrations/00NN_*.sql` + its model

## Rules and traps
- A flow's steps are written with THE FLOW'S tenant columns (`flows.writeSteps`, unscoped), never the editor's: a default's steps are `'*'`. Defaults and copies are written through `unscopedQuery()` — a scoped insert refuses `'*'`.
- No own timers: the only `setInterval` is the lease heartbeat in `underLease()` (unref'd); `test/oneClock.test.mjs` fails on any other. Time-based work goes in `recovery.sweep()`, run by the `workflow-due` job.
- Without `config.keepSchedule`, schedule triggers are refused on save and nothing is due-checked — pass it in the process that serves the API. The host must also register `jobActions` with its jobs in every process that runs jobs.
- `workflow-scheduled`/`workflow-due` are `JOB_ONLY`: never offered as steps.
- Schedule sync waits for the save's commit (`syncLater` → `afterCommit`): the job lives in another DB.
- `startEngine` refuses without `registerApplication()` (applicationId is only for rows in shared `xeplr_configs`; workflow tables are isolated by their own DB — never share one workflow DB between two hosts).
- Host migrations come via `migrationsFor('workflow')` (`XEPLR_WORKFLOW_MIGRATIONS`); filenames must be unique across dirs.
- Steps store `connectionInfoId`, never a login; the host's `resolveConnection` turns it into one at call time.
- Steps get `system.signal` (`lib/stepReport.js`); a cancel from any process aborts it at the next report — new long-running actions must honour it (workspace rule: stops reach the DB).
- `connectDb` registers `mts` only once and only if given; embedded hosts must not pass it.

## Test
- `npm install && npm test` (`node test/run.mjs`, each `*.test.mjs` in its own process, scratch `XEPLR_DATA_DIR`).
- Real-Postgres suites (tasks, parallel, recovery, waits, polling, triggers, sinceLastSuccess (needs devDep `@xeplr/jobs` 3.7+), oneClock, …) need `WORKFLOW_TEST_PG='{"host":"localhost","port":5432,"user":"vikasbhandari","password":""}'`; skipped otherwise. Scratch DBs are created and dropped. `waits.test.mjs` also takes the commit gate's `PG_*` settings, so the gate runs it.
- Per-suite coverage: see README → Tests. The flows facade is tested from `@xeplr/workflow-api` (`test/flows.test.mjs`).
