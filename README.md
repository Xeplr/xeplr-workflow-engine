# @xeplr/workflow-engine

**The workflow engine, with no HTTP in it.** It owns workflow's database and tables, the action catalog, starting and resuming runs, and the flows facade (screens as steps). [`@xeplr/workflow-api`](https://github.com/Xeplr/xeplr-workflow-api) puts the routes on top.

**Free and open source (MIT, [LICENSE](LICENSE))**, on npm as `@xeplr/workflow-engine` and on GitHub at [Xeplr/xeplr-workflow-engine](https://github.com/Xeplr/xeplr-workflow-engine). With [`@xeplr/workflow-api`](https://github.com/Xeplr/xeplr-workflow-api) it is a complete base to automate with and to build your own workflow screens on: every action in `@xeplr/actions` (databases, files, email…), branching, fan-out, waits, job chains and screens as steps. **X-Flow**, Xeplr's premium workflow product, is built on these two packages and adds the visual designer (steps drawn and connected on a canvas) and data operations between steps; neither is part of this package.

```bash
npm install @xeplr/workflow-engine
```

## Use

```js
var engine = require('@xeplr/workflow-engine');

var jobs = require('@xeplr/jobs');

engine.jobActions.forEach(jobs.registerAction);   // in every process that runs jobs
await engine.startEngine({
  db: { name: 'xeplr_bi_workflow', connection: conn, connectionName: 'workflow' },
  startJob: (jobId, body) => jobs.trigger(jobId, body),
  keepSchedule: jobs.keepSchedule,                 // the engine's clock — see below
  finishJob: jobs.finishHandedOff                  // a run tells its job it ended (jobs 3.7+)
});
var run = await engine.runner.startRun(workflowId, params, { user });
await engine.resumeByKey(key, { confirmedBy: userId });
```

Most hosts never call this directly: the API's `registerWorkflow()` calls `startEngine()` first and passes `resumeByKey` and the env lists through.

**The engine runs no timer of its own** ([The clock is @xeplr/jobs](#the-clock-is-xeplrjobs-libschedulesjs)). A workflow "On a schedule" is a job, and everything that falls due with time — Wait boxes, reminders and escalations, file and email watches, runs whose process died — is one system job of `@xeplr/jobs`, every minute. A host without `keepSchedule` cannot save a schedule, and nothing in it is due-checked: give it `@xeplr/jobs`.

The shared `@xeplr/*` libraries (`actions`, `db`, `expression-handler`, `schema-handler`, `utils`) are **peer dependencies**. The host supplies them, so the engine reads the same tenant context and the same action registry as the host. Two copies of `@xeplr/db` would mean two tenant contexts, and a run started in one would not see the other's company.

## Exports (`index.js`)

| Export | Purpose |
|---|---|
| `startEngine(config)` | Connect workflow's database (creating it if missing), run its migrations, ready `xeplr_configs`, register the action catalog. Idempotent. `config.db` is required; throws if no application id is registered. Config: `db` (`{ name, connection, connectionName?, mts?, migrationsTable? }`), `applicationId`, `tenantTables`, `migrations`, `migrate` (`false`: connect without migrating — a second process of an install whose API migrates), `startJob` (below), `keepSchedule` (`jobs.keepSchedule`: how a schedule becomes a job, and the system job of the due work, kept on every start — [below](#the-clock-is-xeplrjobs-libschedulesjs)), `finishJob` (`jobs.finishHandedOff`, jobs 3.7+: how a run tells the job that started it that it ended — needed by a schedule [since the last successful run](#since-the-last-successful-run); pass it in every process that runs flows), `onTask` (`(event, task, info)`: told when a task opens (`'created'`), is due a reminder (`'reminder'`, info `{ by, waited }`), is escalated (`'escalated'`, info `{ from, to, keep, waited }`) or reassigned, so the host notifies people — see [Reminders and escalation](#reminders-and-escalation); pass it in **every** process that runs jobs, because the due work runs wherever the jobs scheduler picks it), `lease` (`{ leaseMs, renewMs }`, default 2 min / 30 s) |
| `resumeByKey(key, output?, opts?)` | Server-side, in-process resume of a run parked on a `wait` step. `opts.status: 'failed'` resolves the step as failed. Throws `err.code` `RESUME_KEY_INVALID` (used/unknown, normal for host routes) or `RESUME_KEY_NOT_READY` (step still running; nothing consumed, retry) |
| `embedRequiredEnv` | `['DB_WORKFLOW']`, spread into a host's `env.required.js`. Spread `@xeplr/actions`' `requiredEnv` too (`XEPLR_DATA_DIR`): a step's files are kept in the run's tenant folder under it, and a file step refuses to run without it |
| `callbackRequiredEnv` | `['WORKFLOW_PUBLIC_URL']`, only for hosts using steps that call out (`job-run`) |
| `MIGRATIONS_DIR`, `TENANT_MIGRATIONS_DIR` | Where the SQL is, for the standalone server and for a bundle that ships the folders |
| `db` | `connectDb`, with `.model(name)` bound to workflow's own connection |
| `runner` | `lib/workflowRunner.js`: `startRun`, `resumeByKey` (`opts.actor`: who answered), `resolveParams`, `collectParams`; admin `cancelRun(runId, { reason, actor })`, `retryRun(runId, { reason, actor })`; `pollStep(workflowId, stepKey)` — one check of a step that keeps checking ([below](#a-step-that-keeps-checking-workflow_stepspoll)) |
| `tasks` | `lib/tasks.js`: `listMine(user, { limit, offset })`, `claim`, `release`, `answer(id, body, user)`, `reassign(id, { userId \| role }, { reason, actor })`, `sweepDue` ([Tasks](#tasks-and-approvals)) |
| `recovery` | `lib/recovery.js`: the due work — `sweep()` runs one pass now (the system job `workflow-due` calls it every minute). No loop. |
| `schedules`, `jobActions` | `lib/schedules.js`: `jobActions` — the two actions a host registers with `@xeplr/jobs` (`workflow-scheduled`, `workflow-due`); `DUE_JOB`, `specFor(workflow)`, `sync(workflowId)` ([The clock](#the-clock-is-xeplrjobs-libschedulesjs)) |
| `waits` | `lib/waits.js`: `wakeDue()` — wakes every Wait step whose time, date or limit has come, and checks those waiting for a file or an email. Run by the sweep ([Waiting](#waiting-the-wait-step)) |
| `versions` | `lib/versions.js`: `stepsForRun(run)` (the steps a run reads), `pinVersion(workflowId, steps)` |
| `flows` | `lib/flows.js`: the flows facade (list, create, put, publish, start, submit, runs) and `touchesScreens` |
| `receiveHook`, `runHookAgain`, `registerHookSource`, `hooks` | `lib/hooks.js`: a call to `/public/hooks/<id>` starts a run; a host says which of its records an id is ([Hooks](#hooks-an-address-another-system-posts-to-libhooksjs)) |
| `cases` | `lib/cases.js`: a record going through a workflow — `start`, `forSubject`, `get`, `list`, `withdraw` ([below](#a-record-through-a-workflow-cases-libcasesjs)) |
| `keepWorkflow(def, { mt?, everyTenant? })` | `lib/kept.js`: a workflow the host ships in code, made, published and kept as described ([below](#a-workflow-the-host-ships-keepworkflow-libkeptjs)) |
| `triggers`, `registerTrigger` | `lib/triggers.js`: what starts a workflow — the registry of kinds, `validate`, `emit`, `checkWatches` (the file and email watches, part of the sweep), `describe` ([Triggers](#triggers-libtriggersjs)) |
| `conditions` | `lib/conditions.js`: `whenToCondition`, `compileTransitions` ([Conditions](#conditions-written-simply-libconditionsjs)) |
| `jobs`, `jobFinished` | `lib/jobs.js`: jobs as steps and as triggers — `setJobStarter`, `jobFinished` ([Jobs](#jobs-as-steps-and-as-triggers-libjobsjs)) |
| `actionCatalog`, `envExposed`, `xcfgSetup` | The action whitelist (and `allowRetry(names)`: a host's own actions that are safe to run again after a crash; `foundWhen(name, rule)` / `isFound(name, output)`: when a step that keeps checking found something), the `WORKFLOW_ENV_EXPOSED` allowlist, the shared `xeplr_configs` attachment |

The package reads `migrations/` and `migrations-tenants/` from disk (`"xeplr": { "readsFromDisk": [...] }` in `package.json`), so a build that compiles it must ship those folders beside it.

## Structure

```
engine/
├─ index.js                 startEngine, resumeByKey, the env lists, and the parts below
├─ lib/
│  ├─ workflowRunner.js     startRun, resumeByKey, resolveParams, collectParams, recoverRun
│  ├─ stepReport.js         a running step's progress, log lines and stop (system.onProgress / log / signal)
│  ├─ versions.js           the steps a run reads: pinned when it starts
│  ├─ recovery.js           sweep(), the due work: runs whose process died, waits past their time, overdue tasks, reminders, Wait steps, watches
│  ├─ schedules.js          the clock is @xeplr/jobs: a schedule as a job, the due-work system job, their two actions
│  ├─ waits.js              wakes Wait steps: their time or date, an arrival, or "took too long"
│  ├─ tasks.js              what people answer: inbox, claim, answer, approvals, reassign
│  ├─ flows.js              the flows facade: screens as steps
│  ├─ triggers.js           what starts a workflow: manual, api, schedule, job, and more
│  ├─ jobs.js               jobs as steps (job-run) and as triggers (jobFinished)
│  ├─ conditions.js         an arrow's `when` compiled into its condition
│  ├─ actionCatalog.js      whitelist of @xeplr/actions built-ins + local actions (data-operation, export-table, slack-send and notify included; notify's senders (slack, email, api, action, whatsapp, database) registered, not offered)
│  ├─ actions/              local actions: job-run, decide, remember, recall, screen-show, approval, wait
│  ├─ envExposed.js         WORKFLOW_ENV_EXPOSED allowlist for {env.*}
│  └─ db.js                 connectDb + model(name) bound to workflow's own connection
├─ db/xcfgSetup.js          shared @xeplr/actions attachConfig({ service: 'xeplr-workflow' })
├─ models/                  Company, Workspace, Workflow, WorkflowStep, WorkflowRun,
│                           WorkflowStepRun, WorkflowResumeKey, WorkflowRunEdge,
│                           WorkflowTriggerState, WorkflowMemory, WorkflowRunPath,
│                           WorkflowVersion, WorkflowRunSplit, WorkflowRunArrival
├─ migrations/              0003–0020, workflow's own tables
├─ migrations-tenants/      0001–0002: standalone workflow's companies / workspaces
└─ test/                    run.mjs + *.test.mjs
```

## Data model and migrations

Both run against workflow's own database:

| Directory | Target DB | How it runs |
|---|---|---|
| `migrations/` | workflow's own (`DB_API` standalone, `DB_WORKFLOW` in BI) | On every boot inside `startEngine` (and once more in the API's `standalone.js`); idempotent. Also the API's `npm run migrate:up`. Plain `.sql`, ledger-tracked by filename, `precede` order |
| `migrations-tenants/` | the same | Inside `startEngine` unless `tenantTables: false` |

| Migration | Creates |
|---|---|
| `0001_companies` | `companies` (l1 tenant) |
| `0002_workspaces` | `workspaces` (l2, under a company) |
| `0003_workflows` | `workflows` — `name`, `description`, `params` (jsonb), `status` (default `draft`) |
| `0004_workflow_steps` | `workflow_steps` — `stepKey` (unique per workflow), `actionName`, `values`, `kind` (`auto`/`wait`), `timeoutMs`, `onError` (`stop`/`continue`), `transitions`, `joinStep`, `position` |
| `0005_workflow_runs` | `workflow_runs` — `status` (`queued`/`running`/`waiting`/`success`/`failed`), `params`, `item`, `trigger`, timings, `error` |
| `0006_workflow_step_runs` | `workflow_step_runs` — copied `stepKey`/`actionName`, resolved `input`, `output`, `error` |
| `0007_workflow_resume_keys` | `workflow_resume_keys` — unique random `key`, `consumedDate` |
| `0008_workflow_run_edges` | `workflow_run_edges` — parent → child run for `each` fan-out; `childRunId` unique |
| `0009` | `workflow_steps.layout` (canvas `{x, y}`) |
| `0010` | `workflow_steps.sampleOutput` |
| `0011` | `workflow_steps.params` |
| `0012` | `workflows.kind` (`workflow` \| `jobs`, default `workflow`) |
| `0013` | `workflows.key` — a stable name a host addresses a flow by, unique per tenant while it is set |
| `0014` | `workflows.trigger` (jsonb) — **what is supposed to start a run**, beside what comes in with it. One shape per kind: `{kind:'manual'}`, `{kind:'api'}`, `{kind:'schedule',cron}`, `{kind:'file',folder,named}`, `{kind:'email',mailbox,folder}`. NULL means "started however it is called", so every existing workflow behaves exactly as it did. **Nothing arms these yet** — the designer records the intent; the pollers and the hook endpoint read it when they land |

| `0015`–`0018` | `workflows.trigger` state and `triggerData`, the after-job shortcut, `maxStepRuns` + `targetStepKey`, `workflow_memory` |
| `0028` | **A run's times are instants.** `workflow_runs.startedAt`, `finishedAt` and `workflow_resume_keys.consumedDate` become `timestamptz` (existing values read as the UTC they were written in). As plain `timestamp`, a server outside UTC read them back shifted by its offset: India showed a 1½-minute run as "5 h 31 min" |
| `0027` | **Reminders and escalation.** `workflow_tasks.nudges` (a task's plan in real times, and what has been sent), `nextNudgeAt` (the soonest thing still due; how the sweep finds and claims it), `alsoFor` (who else may answer after an escalation that kept the task) ([above](#reminders-and-escalation)) |
| `0026` | **Waits.** `workflow_resume_keys.wakeAt`, `wakeOutput`, `watch`, `nextCheckAt` — when a Wait step wakes by itself and with what, and what it checks for ([below](#waiting-the-wait-step)); `workflow_trigger_states.seen`, `lastCheckedAt` — what a watch trigger already started runs for |
| `0025` | `workflow_step_runs.progress` and `.log`: how far a running step has got (its action's newest numbers, and when) and its log lines, oldest first, the newest 300 — saved as it runs, at most every two seconds ([below](#a-running-step-says-how-far-it-has-got)) |
| `0024` | `workflow_tasks.assigneeEmail`: an approver named by email address. Matched against the signed-in user's email; the inbox lists it to that person only |
| `0023` | `workflow_steps.poll` (jsonb, `{ jobId }`): the step keeps checking, on that job's schedule ([below](#a-step-that-keeps-checking-workflow_stepspoll)). Null: it runs once |
| `0022` | `workflow_tasks.openedAt` (timestamptz): when a task opened, as an instant — the inbox's `since`. `recordCreatedDate` is a plain timestamp, read back shifted by the offset on a non-UTC server ("waiting 6 hours" for a task a minute old in India) |
| `0021` | **Tasks.** `workflow_tasks` (a wait a person answers: assignee user or role, claim, decision, due/escalation, history); `workflow_step_runs.actorUserId` (who answered) |
| `0020` | **Splits and meeting points.** `workflow_steps.leave`, `workflow_steps.join`; `workflow_run_splits` (a step that opened paths, each time it ran: `opened`, `joinedAt`); `workflow_run_arrivals` (a path reaching a meeting point with its `decision` and `output`, `late` once met); `workflow_run_paths.fromSplitId` |
| `0019` | **Paths, versions, leases, expiring waits.** `workflow_run_paths` (where a run is — one per run for now); `workflow_versions` (the steps a run started with); `workflow_runs.versionId`, `workflow_runs.lockedUntil`; `workflow_step_runs.pathId`; `workflow_resume_keys.pathId`, `expiresAt`. Gives every unfinished run its path at upgrade |

Every table carries `mtId1`–`mtId4` and **no `applicationId`**: the database a
host gives workflow is the boundary.

## How a run behaves (`lib/workflowRunner.js`)

- **Step values** are resolved with `@xeplr/schema-handler`'s `resolveAll` against
  `{ params, item, steps.<key>.output, previous_step.output, env, resumeKey, resumeUrl }`.
  `previous_step`/`steps` come from what ran in this run, not array position.
  - **A value that is one binding keeps its type** (`from: "{steps.fetch.output.rows}"` hands over the list; `{params.count}` a number). Text around a binding makes text. A field the action declares `string` always gets text. Why: every value used to be text, so a list arrived as its JSON and the data step saw one row that was a string.
  - **Dates are written as asked:** `{trigger.window.from|date:YYYY-MM:Asia/Kolkata}`. A template that cannot be filled (a pipe on something that is not a date, an unknown zone) **fails the run**, naming the step, instead of running with an empty file name.
- **Routing**: no `transitions` → next step by `position`. With transitions →
  first match wins (`@xeplr/expression-handler`); a blank condition is the
  catch-all; targets are a `stepKey`, `end_success` (this path is done),
  `end_failed` (the run fails) or `end_run` (the whole case is done, whatever
  else is open). No match and no catch-all **fails the run**.
  - **Arrows read earlier steps**: `steps.<key>.output.*` as well as `output`,
    `item`, `params`, `trigger` — what a step's values could always read. A
    path reads its own steps and those before its split, never a parallel
    path's.
- **One case on several paths** ([below](#parallel-paths-and-meeting-points)): `leave: 'every'` and `join`.
- **Screens hand over to screens**: a flow's run view carries `previous` — what
  every screen submitted earlier in the run, keyed by screen key, the saved row
  as `values.id` (`lib/flows.js` `previousOf`). Read-only, built from the step
  runs; nothing new is stored, and nothing is checked between screens.
- **Letting a function decide**: a transition `{ decide: 'routeByAmount', targets?: [...] }`
  asks a function the app registered with `@xeplr/actions` under `event: 'decide'`
  where to go. It is called with `{ output, values (= output), params, item, trigger,
  step, runId, targets }` and returns a step key, `end_success` or `end_failed`;
  `targets`, when listed, are the steps it may choose (none: any step). A missing
  function, one written for another event, no answer, or an answer outside
  `targets` **fails the run**, naming the function. Functions registered with an
  `event` are screen functions, never steps: the action catalog leaves them out.
- **Saved connections:** a step stores `connectionInfoId` (and `sourceConnectionInfoId`, `targetConnectionInfoId`), never a password. Just before the action runs, the host's `resolveConnection` (a `startEngine` setting, the same function a host gives `@xeplr/jobs`) turns it into the login, in the call only (`@xeplr/actions`' `resolveConnections`). The step run's recorded `input` keeps the id. A connection that cannot be resolved fails the step (`CONNECTION_NOT_FOUND`), so `onError` and the arrows apply as to any failure. Before, a step needed the login written into it, and every run copied it into its record. `runner.withConnections(input, label)` does the same for a call outside a run: `@xeplr/workflow-api`'s "See a sample" and "Try" use it, so a sample reads through the chosen connection just as a run would.
- **A screen inside a workflow** (`screen-show`, a `wait` step): `values` is what it is handed (rows for a table: `{ "lines": "{steps.match.output.rows}" }`), `assignTo` the role that answers it (empty: anyone in the company), `buttons` what it offers (`Approve, Send back`, or `[{ key: 'approve', label: 'Approve' }, …]`). It is in the action catalog now (it was hidden while no host could answer a screen); its `screen` and `assignTo` name option sources `screens` and `roles` for a host's pickers. The run view (`GET /flows/runs/:runId`) carries the step's `stepName` for a page title. `flows.listWaiting({ user })` is every screen waiting for someone with one of the user's roles (a Super Admin sees all). `flows.submitRun(runId, { values, action }, { user })` refuses someone without the role (`NOT_YOURS`), and with buttons it needs one of them (`ACTION_REQUIRED`, `ACTION_UNKNOWN`); the button pressed is the step's `output.action`, so arrows branch on it. No buttons: one Next, as before.
- **Memory between runs** (`remember` / `recall`, migration 0018 `workflow_memory`): one value per key per workflow, in the run's tenant. `recall` gives `{ found, value, at, runId }`; `remember` replaces the value (no value: just when), and `forget: true` removes it. A key usually carries the period (`bank-recon:{trigger.window.from|date:YYYY-MM}`), so a workflow starts by asking "is September already done?" and ends by saying it is.
- **A loop is stopped:** one step may run at most `maxStepRuns` times in one run (the workflow's setting; default 100, migration 0017). Past that the run fails with `LOOP_LIMIT`, saying how to allow more. An arrow back to an earlier step with no wait step on the way used to spin forever.
- **Going on past a failure follows the arrows** (`onError: 'continue'`): the step's output is `{ failed: true, error: { message, code } }`, the arrows are evaluated on it as on any output (`output.failed = true`), and later steps read it as `{steps.<key>.output.error.message}`. No arrows: the next step by position, as before. It used to go by position even when the step had arrows.
- **Fan-out**: a matching `each` transition goes through the list its `source`
  names (`output.rows`, `item.lines`, `params.…`, `trigger.…`) and creates one child run per matching
  element (`item`), recorded in `workflow_run_edges`. With `joinStep` the parent
  waits and resumes at the join once all children are terminal (guarded by an
  atomic `waiting → running` patch); without it the parent finishes.
  - **At most `limit` children WORK at once** (an arrow setting; default 10). The rest wait as `queued`; each child that ends — or first **parks on a wait** (a customer's reply, an approval, a time) — starts the next. A waiting child holds nothing, so it gives its place up, once (`workflow_run_edges.slotGivenUp`, migration 0032; waking and waiting again, or ending later, starts nobody more). Before, a waiting child kept its place: 500 customers, 10 emails, and the rest only as those 10 replied. A list of 500 used to start 500 runs at the same moment.
  - **Every run that ends tells its parent** (`finishRun` → `afterRunFinished`), however it ended. A child that paused on a wait step and finished on resume used to never tell it, so a parent waiting to join waited forever.
- **Wait steps**: the resume key row is written **before** the action runs;
  the run parks with status `waiting`. If the action fails the key is marked
  consumed.
- **Action failure**: `onError: 'continue'` advances by position; otherwise the
  run fails.
- **Run params**: the run schema is the union of every step's `params` (plus
  legacy `workflows.params` first). Any step requiring a name makes it required;
  otherwise first declaration by position wins. Validated with `applySchema`
  **before** the run row is inserted; undeclared keys are dropped; failure has
  `code: 'PARAMS_INVALID'` and `details`. A workflow that declares nothing
  accepts params unchanged.
- **The campaign's run** reaches every action as `system.campaignRunId`: the run at the top of a fan-out, the same for every "Go one by one" child (a step in a run nobody started gets its own `runId`). With `system.stepKey` it names one step of one campaign — an email's results are found again by it (`@xeplr/email` `sendKey`). `runner.campaignRunOf(runId)`.
- **A wait step's own key** reaches its action as `system.resumeKey` (and
  `{resumeKey}` / `{resumeUrl}` in its values), so an action can hand it to
  something in the same process instead of over a URL.
- **A running step says how far it has got** (`lib/stepReport.js`) — see [below](#a-running-step-says-how-far-it-has-got).
- **Tenant context**: after the first lookup, all DB work runs inside
  `runWithMt()` with the run's stored `mtId`s, because a resume can arrive long
  after the starting request.

Not read by the runner: `workflows.status`, `workflows.kind`,
`workflow_steps.layout`, `workflow_steps.sampleOutput`.

## A running step says how far it has got

Every action a step runs is handed, in `system`:

| | |
|---|---|
| `onProgress(numbers)` | The newest numbers — `{ rowsRead, rowsWritten, percent, … }`, whatever the action counts. A gauge: each call replaces the last |
| `log(message, { level })` | A line for the person watching ("Reading orders.csv (3.0 GB) into orders"). Kept oldest first, the newest 300 |
| `signal` | An `AbortSignal`, aborted when the case is cancelled: the action stops its own work (a load stops between batches) rather than running on to the end. Its `reason` is an error with `code: 'STOPPED'` |

Both are saved on the step run (`workflow_step_runs.progress`, `.log`) **while it runs**, so a run view can show a 3 GB load moving rather than nothing for eight minutes. **At most every two seconds, coalesced:** an action may report every batch, thousands of times, and only the newest numbers are written. No timer — the next report triggers the next write, and the end of the step writes the rest — so nothing is left running.

**A cancel stops the step, from anywhere.** `cancelRun` aborts the signal at once when the step runs in this process; every write also reads the run's status, so a cancel made in another process (another worker, the API while the jobs process runs the step) stops it within two seconds of its next report. Before 4.3.1 a cancelled case's running step carried on to its end.

## Tasks and approvals

A wait that a **person** answers is a task (`workflow_tasks`): a screen
(`screen-show`, one task for its `assignTo` role) or an **approval** (one task
per approver). Machine waits — an email link, a job — stay key-only.

- **The `approval` step** (a `wait` step): `approvers` — roles
  (`"QA Head, Production Head"`) and/or people by **email address**
  (`"QA Head, asha@acme.com"`; text with an `@` is a person, stored
  lower-case). Never a user id: nobody designing a workflow knows one. Its
  field says `pickRoles: true, typeEmails: true`, so a designer offers the
  host's roles to pick and a box to type an address; one that does not know
  those keys shows a text box. `need` — `all` (default), `any`, or a number;
  `order` — `together` (default) or `inTurn` (the next approver's task opens
  when the one before approves); `onReject` — `stop` (default, the first
  reject decides) or `collect`. `need`, `order` and `onReject` carry
  `options` with labels, so a designer shows dropdowns. Then `title`; `notSame`
  (marked `pickSteps`: a designer ticks the flow's steps, stored as their keys
  separated by commas);
  `email` — the designed email each approver is sent, a template name in
  the host's store (`optionsFrom: 'emailTemplates'`); the host puts Approve /
  Reject in it and answers the task from the click. Empty: the host's plain
  "You have a task" mail. `urgent` — listed first in `listMine` (which says
  `urgent` on each task) and marked by the host; both are copied onto each of
  its tasks (`workflow_tasks.urgent`, `emailTemplate`, migration 0031), so the
  host's `onTask` sees them;
  `reminders` (below). Its output, for its arrows and for a meeting
  point after it: `{ decision: 'approved'|'rejected', approved, rejected,
  answers: [{ by, role, decision, comment, at }] }`. It is the meeting point's
  rule counted over tasks: one box to draw, not a split to wire. Needing more
  approvals than people asked fails the step, saying so.
- **What a step hands on, before it runs**: the catalog (`GET /actions`) says
  for each action whether its output can be read without a side effect
  (`preview: true`, @xeplr/actions' `previewAction`; asked through
  @xeplr/workflow-api's `POST /workflows/:id/steps/preview`) and, for one that
  writes or sends, its `example` output. The approval step's example is its
  fixed output (`decision`, `approved`, `rejected`, `answers`), so a designer
  shows it without anyone typing it.
- **Who may act**: the user on the request (`{ id, email, roles }`) — a task
  for an email is the person's whose email it is (any case), for a user id
  theirs, for a role anyone's holding it, for neither anyone's in the
  company; a Super Admin any. A claimed task is the claimer's alone
  (`TASK_CLAIMED`). The engine never reads auth tables.
- **Four eyes**: the person who started the case never approves it; nor does
  anyone who acted at the steps `notSame` names; nor does one person answer the
  same approval twice (`NOT_SAME_PERSON`, `ALREADY_ANSWERED`). A reject needs a
  reason (`REASON_REQUIRED`).
- **Who answered** is recorded: `workflow_step_runs.actorUserId`, and the task's
  `decidedBy`, `decision`, `comment`. A screen submitted through
  `flows.submitRun` closes its task the same way.
- **Withdrawn**: when an approval or a meeting point goes ahead without a task,
  when a wait expires, or when the case ends, its open tasks become `withdrawn`
  and leave every inbox; answering one says `TASK_CLOSED`.
- **The inbox** (`listMine`): open and claimed tasks for the user, their roles,
  or anyone; due first, then oldest; paged (`limit` ≤ 200, `offset`, `total`).
  Each carries its screen and buttons, or Approve/Reject, and the case's
  `period` when what started it had one. A task of a case (`cases.start`)
  carries `subject: { caseId, type, id }` — the record it is about, so an app
  can open that record from the inbox and have it answered there; `null`
  for a run that is not a case.
- **Reminders and escalation**: see [below](#reminders-and-escalation). The
  older `dueInHours` / `escalateTo` still work (told once with
  `onTask('due')`, moved to a role) but are superseded, and hidden from a
  designer's form.
- **Admin** (needs a reason, kept with who gave it): `tasks.reassign` to a user or
  role; `runner.cancelRun` (the case fails as `CANCELLED`, its tasks withdrawn);
  `runner.retryRun` — runs the step a crash interrupted once a person has
  checked it did not already do its work (one-path cases; a case on several
  paths is started again).

## Reminders and escalation

A task step (`approval`, `screen-show`) may carry **`reminders`** in its
values — `hidden` and `control: 'reminders'` in the schema, so a designer
draws its own box for it rather than a form field:

```js
reminders: {
  remind:   [{ after: 8, unit: 'hours', by: ['email', 'app'] }, { after: 16, unit: 'hours', by: ['email', 'app', 'phone'] }],
  escalate: { after: 1, unit: 'days', to: { kind: 'role', value: 'Plant Head' }, keep: true }
}
```

- `unit` is `minutes`, `hours` or `days`; `by` names the channels the HOST
  delivers (the engine only says which). `to.kind` is `person` (an email, or a
  user id), `role`, or `value` — a value bound from an earlier step
  (`{steps.plan.output.supervisorEmail}`), resolved when the task opens: text
  with an `@` is an email, anything else a user id.
- **`keep: true`** (default): the task is also given to them — both can answer
  (`workflow_tasks.alsoFor`, read by `isFor` and the inbox). **`keep: false`**:
  it is handed over; a claim on it is released.
- **When a task opens** the rows become its plan in real times
  (`workflow_tasks.nudges`, `nextNudgeAt`). An approver waiting their turn gets
  theirs when the turn comes, from then.
- **The sweep sends what is due** (`tasks.sweepNudges`, inside the existing
  sweep — no timer of its own): `onTask('reminder', task, { by, waited })`,
  `onTask('escalated', task, { from, to, keep, waited })`. Two rows due in one
  pass are one reminder by every channel either asked for. Each is written in
  the task's `history` and as a line on the step's log ("Reminded QA Head
  (email, app): waiting 8 hours", "Also given to Plant Head: not done after 1
  day by QA Head").
- **Exactly once across processes**: a task is claimed by moving its
  `nextNudgeAt` with a conditional update; only the process whose update
  landed tells the host.
- **Answered, withdrawn or cancelled**: the task leaves `open`/`claimed` and
  the sweep never reads it again — no reminder after a decision, and nothing
  to take down.

### More than one reminder, from the due date, and levels (5.4)

```js
reminders: {
  from: 'due',                                   // counted from the due date (a step's leadTime); default 'open'
  remind: [{ after: 1, unit: 'days', cc: [{ kind: 'owner' }] }],
  repeat: { every: 3, unit: 'days', times: 10 }, // then again every 3 days until done (default at most 50)
  escalate: [                                    // a list is levels, each once, in time order
    { after: 2, unit: 'days', to: { kind: 'role', value: 'Controller', scope: 'plant' } },
    { after: 5, unit: 'days', to: { kind: 'role', value: 'Plant Head' }, cc: [{ kind: 'role', value: 'Management', scope: 'client' }] }
  ]
}
```

`to` and `cc` name a role (`scope` plant or client), a person (an email or a
user id), a value from an earlier step, or `owner` — whoever raised the case.
A repeat is counted from when the last one went, so a server down for a week
sends one reminder, not seven. An escalation goes to whom it names, with its
CC and the person it was waiting on copied. One escalation (an object) is kept
as it always was.

## People on a case's steps, done checks, the order of steps (5.4)

A step of a flow (`lib/flows.js`) can say, beside its screen:

| setting | what it does |
|---|---|
| `assign` | `{ who: [{ kind, value, scope }], mode }` — `kind` `owner`, `role` (`scope` `plant` or `client`), `field` (people named on the record, e.g. its D1 team) or `person`. The host turns it into people (`config.resolveAssignees(rule, { case, runId, stepKey, mt })` → `[{ userId, email, name }]`); the engine never reads the sign-in tables. One task each, with the person's name. `mode`: `any` (one of them; the rest withdrawn), `all` (each does their part, the step goes on after the last — `submitRun` answers `waitingForOthers`), `inTurn` (the next opens when the one before is done). Nobody found: the task opens for the rule's role and a `nobody` notice says so — never silent. |
| `leadTime` | `{ after, unit }` — the task is due that long after it opens; `reminders.from: 'due'` counts from it. |
| `doneWhen` | a registered function, `event: 'stepComplete'`, asked on submit with `{ values, recordId, step, runId, action, case, user }`. It answers `true`, `false`, a sentence, or `{ done, message, missing }`; anything but done is refused **422 `STEP_NOT_DONE`** with its words and `details.missing`. One that throws refuses too. Publishing refuses a name nobody registered, or one written for another event. |
| `needs` | step keys that must be done first. Publishing refuses a flow with a way to the step that does not pass them, by name — any order is allowed (D4 before D2), an impossible one is not (D5 before D4). |
| `buttons` | buttons instead of Next — `[{ key, label, tone, note }]` or `"Approve, Send back"`. Keys are lowercase letters, digits and `_`, unique on the step; `note` is `required` or `optional`. The run view gives them (`buttons`, with `note`); `submitRun(runId, { values, action, note })` needs one of them (`ACTION_REQUIRED`, `ACTION_UNKNOWN`), a `required` note (`NOTE_REQUIRED`, 400; at most 2000 characters, `NOTE_TOO_LONG`). The button is the step's `output.action` — arrows test it (`{ field: 'action', op: '=', value: 'send_back' }`), an arrow back to an earlier step is allowed and opens it again with fresh tasks — and the note `output.note`, with `output.noteBy` (the person's name). The task of the person who pressed it gets `decision` = the button, `comment` = the note and an `answered` history entry. The people of the step it leads to are told with it: their `assigned` notice's `info` carries `note`, `from` (who), `action` and `fromStep`. |

Only the people named (or given it by an escalation, or a Super Admin) submit
a step with `assign`; anyone else hears whom it is for, or that it is not their
turn yet.

**Changing a flow in use** (5.4): `putFlow` on a published flow saves only
what `publishFlow` would accept — refused otherwise (400 `FLOW_INVALID`, every
reason, the flow unchanged). Saved, it stays published: new cases follow it at
once, cases already running keep the steps they started with
(`lib/versions.js`). The steps are replaced in one transaction.

## Notices: every message a row, none missed (`lib/notices.js`, 5.4)

With `config.deliverNotice`, each thing worth telling someone — a task
assigned, reminded, escalated, overdue, a step nobody fits, a notice that could
not be delivered — is written to `workflow_notices` when it happens, and the
sweep (the `workflow-due` job, every minute) hands it to the host:

```js
deliverNotice: async (notice) => {          // { event, to, cc, info, caseId, stepKey, taskId, mt, … }
  // turn roles and the owner into people, send the email / push
  return { sentTo: ['rahul@acme.com'] }     // or { nobody: true, reason }
}                                           // throw: tried again; err.held = true: cannot send at all yet
```

| what happens | the notice |
|---|---|
| delivered | `sent`, with `sentTo` and `sentAt` |
| the host throws | tried again at 5 min, 15 min, 1 h, 3 h, 6 h, 12 h, 24 h; then `failed`, and an `undelivered` notice (to `{ role: 'admin' }`) says what and why |
| `err.held` (mail not set up) | `held`, tried every 15 minutes without using up its tries — out as soon as it can |
| the host finds nobody | `nobody`, and a `nobody` notice for an admin |
| the task is answered first | its reminders and escalations still waiting are `dropped` |

Unique per task, event and occurrence (`dedupeKey`), and claimed with a
conditional update, so two processes send it once. `notices.list({ status,
caseId })` and `notices.retry(id)` are for an admin screen. `onTask` is still
told everything, as before.

## Parallel paths and meeting points

One case can wait on several things at once — QA and production signing off
the same deviation — and move on when enough of them have answered.

- **Leaving** (`workflow_steps.leave`): `first` (default, as always) follows the
  first matching arrow. `every` follows **every** matching arrow, each opening
  its own path. An arrow whose condition is false opens nothing. A step that
  leaves by `every` cannot also have an `each` arrow (refused when saved).
- **Arriving** (`workflow_steps.join`): none (default) — every path that
  arrives runs the step. A **meeting point** `{ wait, stopWhen?, others? }` runs
  **once** for the split's paths:
  - `wait`: `all` (default), `any`, or `{ atLeast: N }` — counted over the paths
    the split actually opened and that can still arrive. A path that ends
    elsewhere (`end_success`) is not waited for; `atLeast` that can no longer be
    reached fails the run (`JOIN_IMPOSSIBLE`) instead of waiting forever.
  - `stopWhen`: a `when` on `arrivals` — `{ field: 'arrivals.rejected', op: '>=', value: 1 }` — runs it early. Compiled into `stopCondition` on save; a designer that compiles its own formulas (as it does an arrow's condition) may save `stopCondition` directly, and it is kept.
  - `others`: `cancel` (default) withdraws the paths still open (their waits
    become `skipped` with `WITHDRAWN`, their links stop working); `finish` lets
    them finish, and their arrival is recorded as `late` and moves nothing.
- **`arrivals`**, read by the meeting step's values and arrows: `rows` (one per
  path: `{ path, from, decision, output }`), `arrived`, `expected`, `approved`,
  `rejected`. A path's `decision` is its last step's `output.decision`, or a
  screen's button (`output.action`); `approve…`/`reject…` are counted.
- **Two answers in the same second** are serialised by a lock on the run row:
  the meeting point runs exactly once.
- **Going back** to the split step splits again; the new split counts afresh,
  and the earlier rounds' arrivals stay in history.
- **The run** is `waiting` when every open path waits, and finishes when none
  is open. `end_failed` on any path fails it and ends the others; every live
  key is spent when a run ends.
- **Paths run one after another** in the call that moves them; "parallel"
  means waiting in parallel. An `each` arrow reached while other paths are open
  fails the run (`EACH_IN_PARALLEL`): put the list before the split or after
  the meeting point.
- **Screens**: a case may wait on two at once. The run view's `waitingOn` lists
  them; `flows.submitRun` takes `stepKey` to say which, and without it refuses
  with `SAY_WHICH_STEP` when there is more than one.

## Surviving a crash and a design edit

- **A run reads the steps it started with** (`lib/versions.js`). `startRun` pins a
  `workflow_versions` row: the first run on a set of steps nobody has run before
  cuts one (recognised by a hash of what the steps do — moving a box on the canvas
  is not a new version), later runs on the same steps reuse it. A design saved
  while a run waits, even one that re-creates every step under new ids as a flow's
  save does, cannot change or strand it. Fan-out children read their parent's.
  Runs from before 0019 have no version and keep reading the live steps.
- **Whoever moves a run holds a lease** (`workflow_runs.lockedUntil`, 2 min,
  renewed every 30 s while a step works, on a timer that never keeps the process
  alive). A process that dies stops renewing.
- **The sweep** (`lib/recovery.js`, run every minute by the system job
  `workflow-due`) takes a `running` run whose lease has passed — one process wins, by
  an atomic conditional patch — and goes on from what the run last recorded:
  nothing yet → start it; a step finished but the next was never chosen → choose
  it (no step is repeated); a step mid-way → **run it again only if it is safe to**
  (it reads, computes or shows: `actionCatalog.SAFE_TO_RETRY`, plus a host's
  `allowRetry(names)`), otherwise the step is marked `interrupted` and the run
  fails with `INTERRUPTED`, naming the step and saying to check it. An email may
  already be sent or a file uploaded; that is for a person to check, not the
  engine to guess. Not after a fan-out had started: some children may exist.
- **A wait expires** after its step's `timeoutMs`: the key carries `expiresAt`,
  and the sweeper resolves it as failed (`TIMED_OUT`, `output.timedOut: true`)
  through `resumeByKey`, so `onError` decides — stop (default) or go on.
- **A resume is one transaction**: the key is spent, the answer recorded and the
  run taken under a lease, or none of it. A crash between them used to leave a
  spent key on a run still `waiting`, which could never be answered again.
- **Where a run is, as rows** (`workflow_run_paths`): each path's step and
  whether it is running, waiting, arrived or done. Step runs and keys carry
  their `pathId`. The sweeper picks up each path that was moving on its own.
- Runs still finish inside the call that moves them, as before: `startRun`
  returns the run as it ended or paused.

## Triggers (`lib/triggers.js`)

**What starts a workflow is its `trigger`**, one shape per kind, and the engine acts on it. Every kind goes through one registry, the way every step goes through the action registry:

| kind | settings | fires |
|---|---|---|
| `manual` | — | someone presses Start (nothing to arm) |
| `api` | — | another system calls the run (nothing to arm) |
| `hook` | `secret?`; `hookId` is minted on first save and kept | another system **posts JSON to the workflow's own address**, `/public/hooks/<hookId>` (served by `@xeplr/workflow-api`), no sign-in; what was posted is `{trigger.body}` ([Hooks](#hooks-an-address-another-system-posts-to-libhooksjs)) |
| `schedule` | `cron` (`"0 9 * * 1"`), `timezone?`, `period?` (a calendar period, or `since-last-success`) | when the cron expression is due — **a job of `@xeplr/jobs`** that starts it ([below](#the-clock-is-xeplrjobs-libschedulesjs)) |
| `job` | `jobId`, `when`: `success` (default) \| `failed` \| `finished` | when that job finishes that way |
| `file` | `folder`, `named?` (`*.csv`), `checkEveryMinutes?` (5) | **each new file** in the folder starts a run, with `{trigger.file}` (`name`, `path`, `size`, `modifiedAt`) |
| `email` | the app's own mailbox; `fromContains?`, `subjectContains?`, `mailboxFolder?`, `checkEveryMinutes?` | **each new email** starts a run, with `{trigger.email}` |

Every kind also takes `enabled: false`, which switches it off without losing it.

The same rules hold for every kind:

- **Only a published workflow fires.** A draft never does.
- **It is checked when it is saved.** The `Workflow` model validates `trigger` on every insert and update; an unknown kind, a job trigger without `jobId` or a cron expression that cannot be read is a 400 naming the problem.
- **A run gets what fired it.** It is stored as `workflow_runs.triggerData` and read by bindings and by the conditions on arrows as `{trigger.*}`: a job's `{trigger.status}`, `{trigger.window.from}`, `{trigger.output.totalRows}`; a schedule's `{trigger.dueAt}`, and the job run that started it, `{trigger.job.jobId}`, `{trigger.job.occurrenceId}`, `{trigger.job.triggeredBy}` (`cron` or `manual`). A run started by hand has `{trigger.kind}` only.
- **What it did is a row.** `workflow_trigger_states` keeps the last fire and its run, the next due time, and the last skip and why: a required parameter nobody supplies, a workflow with no steps. A workflow that cannot start is recorded and never thrown at the job that finished. `describe(workflow)` answers `{ trigger, on, lastFiredAt, lastRunId, lastSkippedAt, lastSkipReason, nextDueAt }`.

**A schedule is a job.** Saving the workflow keeps a job of `@xeplr/jobs` for it; the job starts the run ([The clock](#the-clock-is-xeplrjobs-libschedulesjs)). A job is due first at the next time its cron says, so publishing never starts a run for a time already past. A zone the server cannot read is refused on save, and so is any schedule when the host has not connected jobs.

**A run for a period.** A schedule can say `period`: `previous-day`, `previous-month`, `previous-quarter`, `previous-year` or `current-month`. The run then has `{trigger.window.from}` (included) and `{trigger.window.to}` (not included), the shape a job hands on, worked out at midnight in the trigger's `timezone` (else the server's). The 1st of October in India gives September: `2026-08-31T18:30Z` to `2026-09-30T18:30Z`.

#### Since the last successful run

`period: 'since-last-success'` is not a calendar period: the window is the job's own — from where the last run **that succeeded** stopped, up to now — and the job counts it as loaded **only when the workflow run succeeds**. A run that fails, or does not end within the job's time limit, leaves it where it was, so the next run loads the same period again. For a workflow that loads data incrementally.

- Saving it keeps the workflow's job as a `period` job (`keepSchedule` `incremental: 'period'`). Its `coveredTo` is where the next run starts; empty = everything up to now.
- Each run: `workflow-scheduled` hands the job's run off (`system.handOff`) **before** starting the workflow, then starts it with `{trigger.window.from}` / `{trigger.window.to}` from the job and `triggerData.job.reportsBack`. The job's run waits (**waiting for workflow** on the Jobs screen) and the job stays locked, so the next slot does not load the same period beside it.
- When the run ends — success, failure, or cancelled — `finishRun` tells the job once (`lib/jobs.js` `runEnded` → the host's `finishJob`): success moves `coveredTo`; anything else leaves it. A report that cannot be delivered is logged; the job then times the run out (its `timeoutMinutes`, else 30), counting nothing. **A workflow that waits on people for longer than that needs a longer time limit on its job.**
- Refused on save without `finishJob`, and a run refuses to start in a process without it, or when its job hands no window (saved before jobs 3.7: save the workflow again).

**A trigger gives the run its inputs** (`params`, any kind): each value a template over what fired it, e.g. `{ "month": "{trigger.window.from|date:YYYY-MM:Asia/Kolkata}" }`. Why: a run a trigger started had no inputs, so a workflow with a required one was refused every time it fired.

**What a designer offers.** `triggers.catalog()` lists every kind as `{ kind, label, description, fields }`, where `fields` are the form's boxes (`{ name, label, placeholder?, help?, required?, options? }`). The API serves it at `GET /workflow/triggers`. A designer builds its trigger form from it, so it never offers a kind this engine refuses (one once offered "A file arrives", which no engine had).

**A host's own kinds.** `registerTrigger(kind, { label?, description?, fields?, validate, due?, matches? })`:
- a kind that looks every so often gives `due(trigger, from)`, its next look, and `check(trigger, state)` → `[{ key, data }]`, what is there now (each new key starts a run) — the sweep runs it;
- an event kind gives `matches(trigger, event)`, and the host calls `triggers.emit(kind, event)` when the event happens.

**Watching a folder or a mailbox** (`file`, `email`) is part of the due work (`triggers.checkWatches`, inside `sweep()`), every `checkEveryMinutes`. A due look is **claimed** by a conditional update of its next time, so two processes look once:
- **Each new file or email starts a run of its own.** What was found is remembered on the trigger's state (`seen`, the newest 500), so a file left in the folder is not started again at the next look; it is remembered before its run starts, so a run that fails is not started twice.
- **The first look only notes what is there.** Publishing never starts a run for every file that was already waiting.
- **A look that fails** (the mailbox is down) is recorded as a skip with the reason, and the next look tries again.

## Hooks: an address another system posts to (`lib/hooks.js`)

`receiveHook(hookId, body, headers, mt?)` starts a run for a call to
`/public/hooks/<hookId>` and returns `{ runId, workflowId }` once it has
started — the sender is not kept waiting for the run. The id is the only thing
naming the address (no sign-in), so it is long and random (`newHookId()`, 144
bits).

**What an id belongs to**, in this order:
1. **A host's source** — `registerHookSource(fn)`, `fn(hookId)` → `null` (not
   mine) or `{ workflowKey | workflowId, apiKey?, secret? | secretHash?, enabled?, data? }`. One
   workflow can then serve many addresses, each the host's own record: the
   Slack notifier's one workflow, started for whichever notification was
   posted to. The run gets the source's `data` as `{trigger.data}`.
2. **A workflow's own** — a published workflow whose trigger is
   `{ kind: 'hook', hookId, secret? }`.

**The ids an address carries** (5.7) — `mt`, `{ mtId1?, mtId2?, mtId3?, mtId4? }`,
which `@xeplr/workflow-api` reads from the address's path
(`/public/hooks/<hookId>/acme/store-7` = mtId1, mtId2…) or query
(`?mtId1=acme&mtId2=store-7`). One app serving many apps, companies or
channels says in the address which one a call is for. The run gets them as
**`{trigger.mt}`** (only those given; none = no `mt`), and sending again keeps
them. They are values for the run, **not tenancy**: nothing is scoped by
them, and whoever holds the address's key and secret may send any. Each value
is letters, digits and `_ . : @ -`, at most 100; anything else, or a key that
is not mtId1–mtId4, is refused **400** `HOOK_MT` — after the caller is checked,
so a wrong secret learns nothing about the ids.

**Who may call**, compared in constant time either way:
- **An API key and secret** — a source that gives `apiKey` (with `secret`, or
  only `secretHash`) makes the address work like an API with its own
  credentials: the caller sends **`X-Api-Key`** and **`X-Api-Secret`**, both
  checked every time (a wrong one is refused without saying which). A host
  that keeps only `hashSecret(secret)` (SHA-256, hex) never holds the secret:
  it is shown once and can only be made anew. `newApiKey()` (`hk_…`) and
  `newApiSecret()` (256 bits) make them (`engine.hooks`). A source that gives
  a key with no secret is an error, never an open address.
- **A secret alone** — `secret` or `secretHash` with no key (and a workflow's
  own trigger `secret`) is read from the **`X-Hook-Secret`** header.

Refusals carry `status`: **404** nothing at this address, **401** API key or
secret missing or wrong, **403** switched off or the wrong `X-Hook-Secret`, **400** not a JSON object or an id the address carries is not allowed (`HOOK_MT`), **409** its workflow is not
published or the run could not start (the reason said).

**Sending again**: `runHookAgain(runId)` starts a **new** run with the body (and the address's ids) a
hook run was started with, the address looked up afresh — so a host's source
gives what it says now (a notification's lines as they are today), and an
address switched off since refuses (409). The run it repeats stays as it was.
No secret is asked: the caller is signed in. Only for runs an address started.

## A workflow the host ships: `keepWorkflow` (`lib/kept.js`)

An app whose work is one fixed workflow nobody designs describes it in code
and calls this at every start:

```js
await engine.keepWorkflow({
  key: 'slack-notify', name: 'Send a notification',
  trigger: { kind: 'hook' },
  steps: [{ stepKey: 'send', actionName: 'slack-send', values: { data: '{trigger.body}', lines: '{trigger.data.lines}' },
            transitions: [{ condition: null, mode: 'single', target: 'end_success' }] }]
})   // → { workflow, changed }
```

It is made and published the first time, and brought back to the description
whenever it differs (compared with keys in any order, and a key set to null
inside a value the same as one left out — so a restart with nothing changed
writes nothing); an edit made another way does not survive a start. A
trigger keeps what was minted for it (a hook's id). Runs already going keep the
steps they started with ([Surviving a crash and a design edit](#surviving-a-crash-and-a-design-edit)).

- **A step's `kind`**: `approval`, `wait` and `screen-show` steps are `wait`
  steps (they park the run until someone answers); everything else is `auto`.
  Say `kind` to override.
- **`everyTenant: true`** keeps it as THE DEFAULT every company runs (`'*'` in
  its tenant columns, `lib/scopes.js`): an app many companies sign up to ships its
  approvals once, and each company's cases find it. Without it, it is written
  for the tenant `mt`, or for none.

## A record through a workflow: cases (`lib/cases.js`)

A case is a record (a type and an id — the engine never joins the app's
tables) going through a flow. The app owns the record; the engine owns who is
asked, the order, and what is left.

```js
// Send version 2 of a task's drawings for the client's OK.
var started = await engine.cases.start({
  subjectType: 'task', subjectId: task.id, flowKey: 'approve-task-version',
  params: { approvers: ['mehra@client.in', 'mrs.mehra@client.in'], title: 'Ground-floor layout, version 2' }
}, { user });   // → { started, case }
```

- **One open case per record and flow**: starting again answers with the open
  one (`started: false`), enforced by the database.
- **Who is asked can come from the case**: an approval step's
  `approvers: '{params.approvers}'` reads the list the case was started with
  (emails or roles; a list or "a, b").
- **The answer goes back onto the record** through a last step that is the
  app's own function (registered with `@xeplr/actions` with no `event`):
  `{ actionName: 'recordAnswer', values: { taskId: '{case.subjectId}', decision: '{steps.ok.output.decision}' } }`.
- **`get(id)` / `forSubject({ subjectType, subjectId, flowKey? })`** carry the
  `outcome` once it is over: the last approval's `{ stepKey, decision,
  answers }`, and for one stopped `stopped: { reason, by, withdrawn }`.
  `list(filter)` is the board (no outcome; one query).
- **`withdraw(caseId, { reason }, { user, admin })`**: the person who started
  it takes it back — a newer version replaces the one asked about. Only the
  owner (or `admin`); a reason is required; only an open case. The run stops
  as cancelled (tasks withdrawn, links dead) and the record can start a new
  case at once.
- The case's row follows its run (`runChanged`, called as the run settles), so
  a board is one query. Status: `open` · `done` · `failed` · `cancelled`.

## The clock is @xeplr/jobs (`lib/schedules.js`)

**The engine has no timer of its own.** The one in the source is the lease heartbeat of a run being moved (a liveness renewal, not a schedule). Two kinds of timed work, both run by the jobs scheduler:

1. **A workflow "On a schedule" is a job.** Saving the workflow keeps a job with the workflow's id, action `workflow-scheduled`, its `cron` and `timezone`, named "Workflow: <name>", in the workflow's company. The `Workflow` model does it after every write that can change it — a save, a publish, a trigger switched off or changed to another kind, a delete — after the save commits (`queryContext.afterCommit`; the job is in another database). Unpublished, switched off, another kind, or deleted: the job is removed.
   - **It is on the Jobs screen**, and **pausing it there pauses the workflow**. Saving the workflow again keeps the pause (`@xeplr/jobs` `keepSchedule` never changes `status`).
   - **The run is for the slot the job was due at** (`system.dueAt`), so `{trigger.dueAt}` and the `period`'s `{trigger.window}` are what they were with the engine's own tick, in the trigger's zone.
   - **A run that cannot start** fails the job's run with the reason (on the Jobs screen), and is recorded as a skip on the trigger's state.
   - A job that could not be kept is recorded on the trigger's state (`lastSkipReason`) and logged.
2. **The due work is one system job**, `workflow-due`, every minute, kept by `startEngine` when it has `keepSchedule`. It runs `sweep()`: runs whose process died, Wait boxes past their time, overdue tasks, reminders and escalations, file and email watches. Each piece is claimed in the database, so two processes running it do each thing once. It belongs to every company (`'*'`) and is **read-only on every screen, Super Admin included** (`@xeplr/jobs` migrations/0012); Run now is allowed. **It answers in counts only** — `{ recovered, timedOut, pastDue, reminded, woken, watched }` — because its runs are listed to every company.

**The host wires it**, in-process, the way it wires `startJob`:

```js
engine.jobActions.forEach(jobs.registerAction);   // every process that runs jobs (API, a separate jobs service)
await engine.startEngine({ db, startJob, keepSchedule: jobs.keepSchedule, finishJob: jobs.finishHandedOff, onTask });   // the process that serves the API
```

A process that runs jobs but saves no workflows (a separate scheduler service) registers the actions and passes `onTask`, and needs no `keepSchedule`. **Without `@xeplr/jobs` nothing is due-checked**: a Wait box never wakes, no reminder is sent, a crashed run is never picked up. There is no fallback timer.

## Conditions written simply (`lib/conditions.js`)

An arrow (a transition) can carry `when` instead of an engine `condition`. The engine compiles it into the `condition` every time the step is saved (`WorkflowStep`'s hooks) and keeps `when` beside it, so a screen reads back exactly what it wrote. `when` is one of:

- `{ "field": "trigger.status", "op": "=", "value": "success" }`
- `{ "all": [ … ] }` or `{ "any": [ … ] }`
- empty, meaning "otherwise"

The comparisons are the flows facade's: `=`, `!=`, `>`, `>=`, `<`, `<=`, `contains`, `notContains`, `startsWith`, `endsWith`, `in`, `notIn`, `between`, `isEmpty`, `isNotEmpty`.

A bad `when` is refused when it is saved, naming the step and the arrow. That is how a screen of your own (and the jobs screen's "After this job") writes branches without knowing the node format.

**An arrow the runner could not follow is refused when it is saved** (`checkArrow`, code `TRANSITION_INVALID`, naming the step and arrow):
- `mode` is `single` (the default) or `each`;
- an arrow needs a `target` (a step key, `end_success` or `end_failed`), unless it names a `decide` function;
- an `each` arrow needs `source`, the list it goes through, starting with `output`, `item`, `params` or `trigger`;
- an arrow either decides or goes through a list, not both, and `targets` is a list of step keys.

Why: each of these used to save, and then the live run ended with "No transition matched". A designer once saved every `each` arrow without its `source`, so nothing ever fanned out.

## Jobs as steps and as triggers (`lib/jobs.js`)

A job meets a workflow in two places, and both are ordinary workflows (a third — jobs as the engine's clock — is [above](#the-clock-is-xeplrjobs-libschedulesjs)):

- **As a step:** `job-run` starts a job and parks (a `wait` step) until it reports back. The run carries on with its result.
  - **A busy job is waited for** (`whenBusy: 'wait'`, the default): a job runs one at a time, so the step tries to start it again every `busyRetrySeconds` (30) for up to `busyWaitMinutes` (10), then fails with `JOB_BUSY` saying how long it tried. `whenBusy: 'fail'` fails at once. It only goes on once the job has started, so nothing runs past a job that did not run. The wait is held in the process: a restart during it ends the step.
- **As a trigger:** `{ "kind": "job", "jobId": "…", "when": "success" }` starts the workflow when that job finishes.

Branch on how a job ended with a `decide` step: it does nothing itself, and the conditions on its arrows read `{trigger.*}`.

**A `decide` step (a Condition box) decides on what came into it, and hands that on.** Its `output` is the output of the step before it on its path (`{}` when it is reached first), so its rules read `output.count`, `output.rows`, … — what arrived — and the step after it receives the same data, as if the box were not there. A rule that looks at **each row** (`mode: 'each'`, `source: 'output.rows'`) is checked on each row, with `item.*`: before 4.3 its condition was also checked against the whole result first, where `item.*` does not exist, so an each-row rule with a condition never ran. `test/conditionPassesOn.test.mjs`.

```json
{ "name": "After the nightly load", "status": "published",
  "trigger": { "kind": "job", "jobId": "<load>", "when": "finished" },
  "steps": [
    { "stepKey": "decide", "actionName": "decide", "transitions": [
        { "when": { "field": "trigger.status", "op": "=", "value": "success" }, "target": "report" },
        { "when": null, "target": "alert" } ] },
    { "stepKey": "report", "actionName": "job-run", "kind": "wait",
      "values": { "jobId": "<report job>", "callbackUrl": "{resumeUrl}" } },
    { "stepKey": "alert", "actionName": "send-email", "values": { "to": "ops@example.com", "subject": "Load failed: {trigger.error.message}" } }
  ] }
```

**A finished job gives the workflow it triggers** `{trigger.*}`:
- `jobId` and `status` (`success` / `failed`)
- `error`, when it failed
- `output`: what its action returned
- `window`: the period it ran for. That is the range it was given or, given none, the range its action reports it covered.
- `given` / `used`: those two ranges separately
- `carry`: values carried from the jobs before it
- `path`: the jobs that led here

**When a job started such a run, `job-run` carries it on:**
- **The period flows.** The next job gets the finished job's `window` unless the step's `inputs` set one, so a chain of workflows covers one period from its first job to its last.
- **The next job is offered both earlier ranges**, as `@xeplr/jobs`' `previous.given` / `previous.used`.
- **`carry`** (a `job-run` input) adds values for the jobs after it.
- **`inputs` and `carry` keep their types.** A binding that is the whole value (`"{trigger.output.totalRows}"`) passes `7`, not `"7"`, and an object stays an object. Every other step's input is text, as bindings make it.
- **Loops stop.** A job already on the path, or a path 25 jobs long, fails the step with a message.

The next job takes only `window` and the inputs it lists in `acceptsInputs`; `@xeplr/jobs` refuses the rest, naming them.

**The host connects jobs, in-process.** The engine never imports jobs:

```js
await engine.startEngine({ db, startJob: (jobId, body) => jobs.trigger(jobId, body), keepSchedule: jobs.keepSchedule });
await jobs.init({ /* … */ onFinish: (report) => engine.jobFinished(report) });
```

`jobFinished(report)` takes `@xeplr/jobs`' finish envelope. It resumes the `job-run` step that started the job (retrying while that step parks) and starts every workflow the job triggers. Without `startJob`, `job-run` starts jobs over HTTP (`jobsUrl`, and `WORKFLOW_PUBLIC_URL` for the callback).

**Job chains are gone.** Migration 0015 converts each "After this job" chain (kind `job-chain`) into an ordinary workflow:
- it gets a `job` trigger (`when: finished`) and the key `after-job-<jobId>`, the one the jobs screen's shortcut uses;
- its `decide` and `job-run` steps keep the same behaviour, and each arrow keeps its rule's `when`;
- conditions and bindings now read `trigger.*`.

Migration 0016 repairs a database that ran 0015's first release, which left the key empty and the arrows without `when`. A single comparison gets its `when` back. A nested one still runs as before, and the jobs screen says it was changed elsewhere.

## Waiting: the Wait step

**One step for every wait that is not a person's task** (`lib/actions/wait.js`, action `wait`). It asks one question, "Wait until …", with three answers:

| `until` | settings | ends when |
|---|---|---|
| `time` | `amount`, `unit` (`minutes` / `hours` / `days`) | that long has passed. Output `{ waited: true }` |
| `date` | `date` — a value from an earlier step or typed (`2026-12-01` is midnight that day on the server's clock) | that moment has come (one already past: at the next pass) |
| `arrival` | `arrives`: `reply`, `file` (`folder`, `named?`) or `email` (the app's own mailbox; `fromContains?`, `subjectContains?`) | it arrives. Output `{ arrived: true, files \| messages }`, or for a reply what was sent with it |

For something arriving, one optional limit: **`tooLongAmount` + `tooLongUnit`** ("if it takes longer than 3 days"). Past it the wait ends with `{ tooLong: true }`, so an arrow of its own (`output.tooLong = true`, drawn as "Took too long") can send a reminder and come back to the Wait.

**Any step that waits can have the same limit.** An action that says until when it waits — `output.tooLongAt`, an ISO time (Send an email with **If it takes longer than**, `@xeplr/actions` 2.33+) — gets it written on its resume key as the wake time; past it the step is woken with `{ tooLong: true }` and takes its "Took too long" arrow, and the key is spent, so a late answer is refused (`RESUME_KEY_INVALID`). Running out is **not a failure**: the run goes on down that arrow. No `tooLongAt`: the step waits as long as it takes.

- **A reply** is sent to the step's own address (`POST /public/resume/<key>` in `@xeplr/workflow-api`), shown on the step as `output.replyLink` while it waits.
- **A file or an email is checked every `checkEveryMinutes` (5)** while the run waits. Only mail that came in after the wait began counts; a file counts if it is in the folder. The run goes on with what arrived.
- **A person's task is not waited for here.** An approval or a screen has its own lateness (due dates); one place for "a person is late", not two.
- **It is always a wait step:** saved as `auto`, the model makes it `wait`.

**How it wakes.** The step writes on its resume key when to wake (`wakeAt` and `wakeOutput`) and what to check (`watch`, `nextCheckAt`), and the run parks as every wait does. `waits.wakeDue()` answers due keys and runs due checks, each through `resumeByKey`, which spends the key in one transaction: a wait is woken once, however many processes sweep, and an arrival and its "too long" cannot both win. A check is claimed by moving `nextCheckAt` forward with a conditional update, so two processes check once. **It adds no timer:** `wakeDue()` runs inside the sweep, which the system job `workflow-due` runs every minute — so a wait is woken within about a minute of its time. A wait outlives the process that parked it: everything is on its key.

The older ways stay for code that uses them: a step's `timeoutMs` (a wait that fails as `TIMED_OUT`) and a step that keeps checking (below). A designer offers the Wait step and the `file` / `email` triggers instead.

## A step that keeps checking (`workflow_steps.poll`)

*Superseded for new designs by the `file` and `email` triggers (a run per arrival) and the Wait step (this run waits for one).*

Any step can be made to keep checking: a folder (`file-list`), a mailbox
(`email-read`), a table (`db-fetch`). How often is a **job's** schedule — the
step has its own job, and `poll` names it:

```json
{ "stepKey": "watch", "actionName": "file-list", "values": { "folder": "/data/inbox" },
  "poll": { "jobId": "<its job>" },
  "transitions": [{ "mode": "each", "source": "output.files", "target": "read" }] }
```

The job runs the action `workflow-poll` with `{ workflowId, stepKey }`. The engine
registers it (hidden from the step palette); the host creates the job.

- **A run that reaches the step parks there, listening.** The step is not run on arrival; the job runs it.
- **Each tick runs the step again** for every run listening on it, with that run's values:
  - **found nothing:** the step records when it checked (`output.checks`, `lastCheckedAt`). No run starts;
  - **found something:** a run of its own starts from the step's arrows, with what was found as the step's output. An `each` arrow then gives one run per file. That run is linked to the listening run (`workflow_run_edges`, `trigger: 'poll'`), and reads every earlier step's output as `{steps.<key>.output}`, just as the steps after it would have done;
  - **the check failed:** recorded on the step (`output.lastError`) and in the tick's result. It keeps listening.
- **The listening run stays `waiting`**, whatever its runs do. Cancelling it stops it.
- **What counts as found is each action's own rule.** Without one, an output with a count (`count`, `messageCount`, `rowCount`…) found something when the count is above zero; otherwise, any list in it that is not empty. A host adds its own with `actionCatalog.foundWhen(name, (output) => …)`.

## Tests

```bash
npm test          # node test/run.mjs — each *.test.mjs in its own process
```

`test/run.mjs` gives every suite a scratch `XEPLR_DATA_DIR` unless one is set. No database or network needed, except the suites marked "On a real Postgres", `oneClock.test.mjs` and `triggers.test.mjs`, which run on a real Postgres when `WORKFLOW_TEST_PG='{"host":…,"port":…,"user":…,"password":…}'` is set (scratch databases, created and dropped) and is skipped otherwise. CI and the release start a throwaway Postgres and set it, so neither ships on a skipped suite. `npm install` first: the peers install with it.

| Suite | Covers |
|---|---|
| `flowButtons.test.mjs` | On a real Postgres: a flow step's buttons checked on save (keys, duplicates, notes, shape), kept with tones and notes; Send back needing its note, going back to D5 with a fresh task for the owner, the note on the presser's task and in the owner's assigned notice, the approval opening again and approving; an optional note left out |
| `casePeople.test.mjs` | On a real Postgres: a published flow takes only a change that could be published, new cases follow it, running ones keep theirs; publish refuses a step reachable without what it `needs` and an unregistered or wrong `doneWhen`; `assign` → one named task per person the host resolves (any / all / in turn), someone else refused by name, nobody found said in a notice; `doneWhen` refusing 422 with its words; `leadTime` → due; reminders from the due date, repeating, escalation levels with CC; notices sent, retried, held, failed → undelivered, nobody, deduped, dropped once answered |
| `caseApprovals.test.mjs` | On a real Postgres, as an app many companies sign up to: a kept flow for every tenant (`everyTenant`, `'*'`, unchanged on a second start); a case naming its approvers (`{params.approvers}`), a task each by email, the host told; another company not seeing it; any one approving; the app's own last step writing the answer back; the outcome on the case; withdraw refused to another and without a reason, by its owner cancelling it and withdrawing its task, refused twice, a new case at once, by an admin; a reject's outcome and write-back |
| `hooks.test.mjs` | On a real Postgres: a workflow's own address — its id minted once and kept, a call starting a run that reads `{trigger.body}`, every refusal by status (unknown, malformed, no or wrong secret, not an object, a draft, switched off); `keepWorkflow` made, unchanged on a second start, its hook id kept, a new description applied, an edit not surviving; a host's addresses — one workflow, many senders, each with its own secret, data and switch; an address with its own API key and secret (kept as a hash, or plain): refused 401 for no key, the key alone, either wrong, the hash sent, the secret as X-Hook-Secret; a key with no secret is an error; a removed source answering for nothing; a hook run sent again as a new run with the source's data now, refused when switched off, for a run no address started, or none |
| `failedOutput.test.mjs` | On a real Postgres: a step that fails after part of its work keeps its error AND what it did (`err.output`, handed on by `@xeplr/actions` 2.8's `runAction`); one that fails with nothing to say keeps no output |
| `conditions.test.mjs` | `when` → condition: a comparison, otherwise, nested all/any, every refusal naming the step and arrow, `when` kept beside the compiled condition |
| `triggers.test.mjs` | Triggers with the real `@xeplr/jobs`, wired as a host wires it:
- every refusal when saved
- a job finishing starts the workflows it triggers, B and D running with A's period
- `success`, `failed` and `finished`
- a trigger switched off, and a draft, never firing
- a loop stopped
- a workflow that cannot start, recorded as a skip
- a schedule as a job: kept on save in its company with its cron and zone, none for one switched off or a draft, the due-work system job; **the real jobs scheduler starting it** for the slot it was due at, with the month before in Kolkata; **pausing the job pausing the workflow**, a re-save keeping the pause, resuming it; the job following a new cron, a draft, a switch-off, another kind, a delete, a removal; no schedule without jobs connected
- migration 0015 turning an old job chain into a workflow that runs, with its key and `when` arrows
- migration 0016 repairing one converted early, and changing nothing on a second run |
| `oneClock.test.mjs` | **No `setInterval` in the source but the lease heartbeat**, and no loop to start; on a real Postgres with the real jobs scheduler: the due-work system job kept on start, every company's, kept once; **a Wait box not woken with no clock, then woken by the due job with two schedulers running (`oneClock.child.mjs`), the step after it run once**; the due job answering in counts only |
| `actionCatalog.test.mjs` | Ready vs placeholder detection; registered names are kebab-case; `spawnProgram` not offered; `slack-send` and `notify` offered and not retried after a crash; notify's `slack`, `email` and `api` senders registered but not offered (`action`, `whatsapp` and `database` too, once the installed actions has them); `decide` and `job-run` offered; the file steps offered, `file-delete` among them; `workflow-poll` registered but hidden; the jobs' own `workflow-scheduled` and `workflow-due` never offered as steps |
| `waits.test.mjs` | On a real Postgres, with real files: waiting some time (parked, not woken early, woken once it passed); until a date (past wakes, ahead stays, a bare day is midnight, an unreadable one fails saying so); a file arriving in time taking the normal arrow with the file, nothing in time taking "Took too long", the run that got its file not woken again; **a wait woken by another process, and two processes at the same instant running the next step once**; a step saved as `auto` parking anyway; **any waiting step whose action gives `tooLongAt`**: the limit on its key, an answer in time taking the normal arrow, none taking "Took too long" with the run going on, a late answer refused, no limit = no wake time; the `file` trigger noting what was there, starting one run per new file with `{trigger.file}`, starting none for the same files again, and refusing a trigger with no folder |
| `stepProgress.test.mjs` | On a real Postgres: a step's numbers and log readable from outside while it runs, and the last of them once it ends, in order; a hundred reports written as the newest only; a cancel stopping the step part-way and the case ending `CANCELLED`; a cancel written by another process stopping it at its next report |
| `polling.test.mjs` | On a real Postgres: a run parking on a step that keeps checking, the step not run on arrival; a tick finding nothing starting nothing and recording the check; each find a run of its own, with what was found and the earlier steps' outputs, linked to the listening run, which keeps waiting; a failed check recorded while it keeps listening; cancelling stopping it; an `each` arrow giving a run per file; what counts as found, and an action's own rule; a step that does not poll versioned as before |
| `runningSafely.test.mjs` | On a real Postgres: a loop stopped at `maxStepRuns`; a failure routed by its arrows with its error readable; an `each` arrow never past its limit, joining once; children that paused and were resumed still letting the parent join; `job-run` waiting for a busy job, failing at once with `whenBusy: fail`, and giving up after `busyWaitMinutes` |
| `screensInWorkflows.test.mjs` | On a real Postgres: a review screen handed rows, assigned to Accounts and listed only for Accounts (and a Super Admin); refused to another role; needing one of its own buttons; Approve and Send back taking their own arrows with the ticked rows; nothing waiting for another company |
| `sinceLastSuccess.test.mjs` | On a real Postgres with the real `@xeplr/jobs` 3.7: refused on save without `finishJob`; the job kept as `period`; a run gets the job's window and run, the job waits locked while the workflow runs, and its success moves `coveredTo`; a failed run leaves it and the next run starts from the same place; a job handing no window refused; another period switches it back; a report nobody waits for, or one that fails, is not thrown |
| `periodsAndMemory.test.mjs` | On a real Postgres with the real jobs scheduler: a monthly schedule's job firing on the 1st with September's window in India and its required input filled from it; `recall`/`remember` making a second run for the same month do nothing and a new month run; memory per workflow and per company; `forget` |
| `typedValues.test.mjs` | On a real Postgres: an http-request through a saved API connection (token never recorded) and a db-fetch through a saved database connection, its id recorded and never the login, and a deleted connection failing the step; rows from one step filtered by the data step as a list; a period written as a month in a zone; text fields get text, numbers and lists keep their type; a bad template fails the run by step |
| `envExposed.test.mjs` | Nothing exposed by default; exact, case-sensitive matching; globs fail closed (against real `interpolateAll`) |
| `requires.test.mjs` | Every relative `require` in this package points at a file (Node only notices a missing one when the line runs; a bundler refuses it up front) |
| `paths.test.mjs` | `MIGRATIONS_DIR` and `TENANT_MIGRATIONS_DIR` exist inside the package, hold SQL, and are listed in `readsFromDisk` (an undefined one makes the migrator run the HOST's `./migrations` against workflow's database) |
| `runParams.test.mjs` | `resolveParams` / `collectParams`: required, defaults, types, typos, union rules |
| `tasks.test.mjs` | On a real Postgres: an approval by two roles, each seeing only theirs, deciding once both approve and recording who; a reject needing a reason, deciding at once and withdrawing the other; four eyes (requester, `notSame`, one person twice); any one, at least 2, more than asked refused, in turn; claim, refusal to another, release; a screen as a task, by its role, through either route; overdue telling the host once and escalating with history; reassign and cancel needing reasons; retry of an interrupted case; approvals on parallel paths feeding a meeting point; an expired wait withdrawing; the inbox paging |
| `parallel.test.mjs` | On a real Postgres: a split opening a path per arrow and the case waiting on both; one answer not enough, two moving it once, with every answer readable; **two answers in the same instant running the meeting point once**; a reject going back at once, the other approver withdrawn and their link dead; any one of three; at least 2 of 3 with the third finishing late; a false arrow opening nothing to wait for; an unreachable `atLeast` failing; a path not reading a parallel path's steps; arrows reading earlier steps; going back counting afresh; `end_run`, `end_failed`, `end_success` from one path; what cannot be saved; `each` on parallel paths refused; two screens waiting and a submit naming which; a crash with two paths; a plain workflow unchanged |
| `recovery.test.mjs` | On a real Postgres: every run records its path, and its step runs and keys name it; a run waiting while its design was saved over (new step ids) is answered and goes on as it started, a later run reads the new design, unchanged steps reuse a version; a wait past `timeoutMs` fails as `TIMED_OUT`, or goes on with `onError: continue`; **a process killed for real mid-step** (`recovery.child.mjs`, `SIGKILL`): left alone while its lease holds, then a step that may have had an effect stopped as `INTERRUPTED` and not repeated, a step safe to run again run again; a run that died before its first step started, one that died between steps going on without repeating one; a run waiting from before 0019 given its path by the migration and answered |

The flows facade is tested from `@xeplr/workflow-api` (`test/flows.test.mjs`), through its real router.
