var path = require('path');
var { up } = require('@xeplr/db').sqlMigrator;
var { resolveConfig, registerApplication, getApplicationId, migrationsFor, ensureDatabaseFor } = require('@xeplr/db');
var connectDb = require('./lib/db');
var actionCatalog = require('./lib/actionCatalog');
var envExposed = require('./lib/envExposed');
var workflowRunner = require('./lib/workflowRunner');
var flows = require('./lib/flows');
var cases = require('./lib/cases');
var scopes = require('./lib/scopes');
var jobs = require('./lib/jobs');
var triggers = require('./lib/triggers');
var recovery = require('./lib/recovery');
var schedules = require('./lib/schedules');
var versions = require('./lib/versions');
var tasks = require('./lib/tasks');
var notices = require('./lib/notices');
var xcfgSetup = require('./db/xcfgSetup');

// THE WORKFLOW ENGINE — everything that runs a workflow, with no HTTP in it:
// its database and tables, the action catalog, starting and resuming runs, and
// the flows facade (screens as steps). @xeplr/workflow-api puts routes on top
// of this; a host that only RUNS workflows (a job that starts one, a link that
// resumes one) can use this alone.

// Where the engine's SQL lives. Exported so a deployment that ships these
// folders somewhere else (a compiled bundle) and the standalone server read
// the same paths rather than each re-deriving them.
var MIGRATIONS_DIR = path.join(__dirname, 'migrations');
var TENANT_MIGRATIONS_DIR = path.join(__dirname, 'migrations-tenants');

/**
 * Connect workflow's own database, bring its tables up to date and register
 * its actions. Idempotent; the API's registerWorkflow() calls it first.
 *
 * @param {object} config
 * @param {object} config.db - { name, connection, mts?, connectionName?, migrationsTable? } —
 *   see lib/db.js. migrationsTable: workflow's own migration ledger, for a
 *   database it SHARES with its host (default: @xeplr/db's xeplr_migrations).
 * @param {boolean} [config.tenantTables=true] - false: do not create
 *   standalone workflow's own companies / workspaces tables.
 * @param {string} [config.applicationId] - the PRODUCT running this; see below.
 * @param {string|string[]} [config.migrations] - a host's extra migrations
 *   for workflow's database (default: XEPLR_WORKFLOW_MIGRATIONS).
 * @param {boolean} [config.migrate=true] - false: connect without running
 *   migrations, for a second process of an install whose API migrates.
 * @param {Function} [config.startJob] - async (jobId, { inputs, chain,
 *   callbackUrl }) → { occurrenceId }: how this host starts a job. With
 *   @xeplr/jobs in the same process, `(id, body) => jobs.trigger(id, body)`.
 *   Used by the job-run step; unset, it falls back to its jobsUrl over HTTP.
 * @param {Function} [config.resolveConnection] - async (connectionInfoId,
 *   { field, inputs }) → a login, or { dbType, connection }: how this host
 *   turns a saved connection's id into its login. A step then stores
 *   `connectionInfoId` and never a password; the login exists only in the
 *   call to the action (@xeplr/actions' resolveConnections). The same
 *   function a host gives @xeplr/jobs.
 * @param {Function} [config.keepSchedule] - async (id, spec | null, { system }?)
 *   → the job: how this host keeps a schedule as a job. With @xeplr/jobs in
 *   the same process, `jobs.keepSchedule`. THE ENGINE HAS NO CLOCK: a workflow
 *   "On a schedule" is a job that starts it, and the engine's due work (Wait
 *   boxes, reminders, watches, crash recovery) is the system job
 *   `workflow-due`, kept here on start (lib/schedules.js). The host also
 *   registers `jobActions` with its jobs, in every process that runs jobs.
 *   Unset, a schedule trigger is refused on save and nothing is due-checked:
 *   pass it in the process that serves the API.
 * @param {Function} [config.finishJob] - async (occurrenceId, { status,
 *   output, error }) → { closed }: how a run tells the job that started it
 *   that it has ended. With @xeplr/jobs 3.7+ in the same process,
 *   `jobs.finishHandedOff`. Needed by a schedule "since the last successful
 *   run" (the job counts its period as loaded only when the run succeeds);
 *   unset, that period is refused on save. Pass it in every process that runs
 *   flows and jobs.
 * @param {Function} [config.onTask] - (event, task) → void: told when a task
 *   opens ('created'), passes its dueAt ('due'), is escalated ('escalated') or
 *   reassigned ('reassigned'), so the host can notify people. The engine knows
 *   a role's name, not its members' addresses.
 * @param {Function} [config.resolveAssignees] - async (rule, ctx) → [{ userId,
 *   email, name }]: who a step's `assign` rule names now, for this case — "the
 *   owner", "the Controller at this plant", "the D1 team". The engine never
 *   reads the sign-in tables. Pass it in every process that runs flows.
 * @param {Function} [config.deliverNotice] - async (notice) → { sentTo } |
 *   { nobody: true, reason }: send one notice (lib/notices.js) — a task
 *   assigned, reminded, escalated, overdue, nobody to send to, undelivered.
 *   Throw to have it retried (err.held: cannot send at all yet, wait without
 *   counting). Set, every message is a row delivered by the sweep and never
 *   lost; pass it in every process that runs jobs.
 * @param {object} [config.lease] - { leaseMs, renewMs }: how long a process
 *   holds a run it is moving (default 2 min, renewed every 30 s). A run is
 *   recovered only after its lease has passed, so this is also how long a
 *   crash goes unnoticed.
 */
async function startEngine(config) {
  config = config || {};
  if (config.startJob !== undefined) jobs.setJobStarter(config.startJob);
  if (config.resolveConnection !== undefined) workflowRunner.setConnectionResolver(config.resolveConnection);
  if (!config.db) {
    throw new Error('startEngine: config.db is required — workflow owns its own domain data regardless of how it is mounted');
  }
  // WORKFLOW'S OWN TABLES CARRY NO applicationId. Each host supplies its own
  // database (config.db), so that database is the boundary — a column holding
  // one constant value in every row would buy nothing, which is the same
  // reason xeplr_bi and the auth DBs do not have one either.
  //
  // The identity is still REQUIRED, because this mount also writes to
  // xeplr_configs — the one store that genuinely is shared by every app and
  // cannot be split per consumer (reference data, plus import_meta). Rows
  // there are attributed by applicationId, so a mount that skipped this would
  // quietly file its movement metadata under the package name instead of the
  // product's.
  //
  // Inherited by default: a host registers itself once at boot and every
  // sub-product it mounts picks it up with no further wiring. config
  // .applicationId is accepted for a host that would rather be explicit, and
  // is idempotent under the same value.
  if (config.applicationId) registerApplication(config.applicationId);
  if (!getApplicationId()) {
    throw new Error(
      'startEngine: no application registered. Call registerApplication("<this-product>") ' +
      'from @xeplr/db once at host startup (or pass config.applicationId). It attributes the ' +
      'rows this mount writes to the SHARED xeplr_configs database; workflow\'s own tables are ' +
      'separated by having their own database, not by this.');
  }

  await connectDb(config.db);

  // ITS OWN TABLES, ITS OWN JOB — for the same reason config.db is required in
  // both modes. This lived in orchestration/standalone.js, so a host that
  // embedded workflow got a connection to a database with none of workflow's
  // tables in it, and the first request failed on a missing relation.
  //
  // Idempotent, so a host that also runs them loses nothing by this.
  //
  // The migrator resolves its connection BY NAME from a registry that
  // getConnection above does not populate, so the name has to be resolved
  // explicitly first. Without this an embedded mount died on
  // 'No resolved config for "WORKFLOW"' and the whole product silently did
  // not appear — while every /workflow/* path still answered 401, because the
  // host's auth middleware runs before routing and a missing route never got
  // the chance to 404.
  var migrationConnection = config.db.connectionName || 'workflow';
  await resolveConfig(migrationConnection, config.db.connection);

  // CREATE IT IF IT IS NOT THERE. Each host gives workflow its own database
  // (xeplr_bi_workflow, xeplr_erp_workflow) — that separation is the entire
  // isolation model, so pointing a host at a name that does not exist yet is
  // the NORMAL first boot, not an error state. Without this it failed on
  // "database does not exist" and every host had to run a manual createdb
  // that nothing in the config hinted at. Same as @xeplr/email does.
  // migrate: false — connect only. For a second process of the same install
  // (BI's separate jobs service) that must not race the API's own migration
  // run at deploy: the API migrates, this one uses the tables it made.
  if (config.migrate !== false) {
    var ensured = await ensureDatabaseFor(config.db.connection, config.db.name);
    if (ensured.created) console.log('[workflow] created database ' + config.db.name);
    // XEPLR_WORKFLOW_MIGRATIONS — a host adds its own tables or seed rows to
    // workflow's database without editing this package. Same convention as
    // every other xeplr library (see @xeplr/db's app-migrations.js); config
    // .migrations lets an embedding host pass them directly instead, since a
    // host that already has the paths in code should not have to route them
    // back out through the environment.
    //
    // SHARING A DATABASE. A host may give workflow its OWN database (BI's
    // xeplr_bi_workflow) or put it in the host's (an app from @xeplr/cli). In a
    // shared one, config.db.migrationsTable keeps workflow's record of what ran
    // apart from the host's — both use @xeplr/db's migrator, and one ledger
    // would mix the two histories by filename.
    var ledger = config.db.migrationsTable || undefined;

    // companies / workspaces are STANDALONE workflow's own tenant lists — the
    // lists behind its "pick a company, then a workspace" screens. Nothing in a
    // workflow, step or run references them (runs carry mtId1/mtId2 as plain
    // ids), and an embedded host has its own tenants, or none — so a host says
    // tenantTables: false and they are not created. That is also what lets
    // workflow share a database that already has a "companies" table.
    if (config.tenantTables !== false) {
      var tenants = await up({
        db: config.db.name,
        dir: TENANT_MIGRATIONS_DIR,
        type: 'precede',
        connectionName: migrationConnection,
        tableName: ledger
      });
      if (tenants.migrations.length) console.log('[workflow] ran ' + tenants.migrations.length + ' tenant-table migrations');
    }

    var migrated = await up({
      db: config.db.name,
      dir: MIGRATIONS_DIR,
      extDir: config.migrations || migrationsFor('workflow'),
      type: 'precede',
      connectionName: migrationConnection,
      tableName: ledger
    });
    if (migrated.migrations.length) {
      console.log('[workflow] ran ' + migrated.migrations.length + ' migrations');
    }
  }



  // THE ACTION CATALOG, for the same reason the migrations above moved here.
  // This lived only in orchestration/standalone.js, so an embedded host got a
  // mounted product whose registry was empty: GET /actions answered 200 with
  // an empty list, the step editor's Action dropdown drew nothing, and there
  // was no error anywhere to explain why — the one failure mode the whitelist
  // in lib/actionCatalog.js is otherwise careful to make loud.
  //
  // Idempotent (register() overwrites by name), so a host that somehow also
  // registers them loses nothing.
  //
  // xeplr_configs is best-effort HERE and fail-fast in standalone, and the
  // difference is deliberate: standalone owns its whole process and should
  // refuse to boot half-configured, whereas failing a host's mount over one
  // action that records movement metadata would take down a product that is
  // otherwise entirely functional. The warning names what was lost.
  try {
    await xcfgSetup.ready();
  } catch (err) {
    console.warn('[workflow] xeplr_configs unavailable (' + err.message + ') — actions needing it are not offered');
  }
  var registered = actionCatalog.registerAll();
  console.log('[workflow] registered ' + registered.length + ' actions: ' + registered.join(', '));

  // Say out loud what step templates can read out of the environment. Silent
  // by default (nothing exposed unless WORKFLOW_ENV_EXPOSED names it), so a
  // line here means somebody opted in — and a list that accidentally names a
  // secret is only catchable if it is visible somewhere.
  envExposed.logExposure();

  if (config.lease) workflowRunner.setLeaseTiming(config.lease);
  if (config.onTask !== undefined) tasks.setTaskHook(config.onTask);
  if (config.resolveAssignees !== undefined) tasks.setAssigneeResolver(config.resolveAssignees);
  if (config.deliverNotice !== undefined) notices.setDeliver(config.deliverNotice);

  // NO TIMER HERE. The jobs scheduler is the one clock: schedules are jobs,
  // and the due work is the system job kept now (idempotent — every start
  // keeps it, nobody can change it from the screen).
  if (config.keepSchedule !== undefined) jobs.setScheduleKeeper(config.keepSchedule);
  if (config.finishJob !== undefined) jobs.setJobFinisher(config.finishJob);
  if (jobs.scheduleKeeper()) {
    await schedules.keepDueJob();
    console.log('[workflow] due work runs as the job "' + schedules.DUE_JOB.id + '", every minute');
  }
}

// Env vars a HOST embedding workflow must supply — spread into the host's
// env.required.js so a missing one fails at startup rather than at mount:
//
//   ...require('@xeplr/workflow-engine').embedRequiredEnv,   // DB_WORKFLOW
//
// Named `embedRequiredEnv`, not `requiredEnv`, because it is not the same
// list as this package's OWN standalone process needs (see env.required.js,
// which uses DB_API for the very same database — a standalone deployment
// names its own store, an embedded one is given a separate one by its host).
// Two deployments, two questions, two lists.
//
// DB_WORKFLOW only: the SERVER login comes from the shared
// XEPLR_DB_CONNECTION, and workflow never reads either itself — the host
// passes both into registerWorkflow({ db }). This list exists so the host is
// told what to pass before it boots.
var embedRequiredEnv = [
  'DB_WORKFLOW'
];

/**
 * Resume a run parked on a 'wait' step. THE ENTIRE consumer-side contract for
 * waiting — the caller never needs to know which run or step the key belongs
 * to, because that lookup lives in workflow_resume_keys alone.
 *
 *   var { resumeByKey } = require('@xeplr/workflow-engine');
 *   await resumeByKey(key, { confirmedBy: userId });
 *
 * SERVER-SIDE, IN-PROCESS, DELIBERATELY. This is not something a browser
 * calls. The host's own route — the activation link's landing route, the
 * confirm button's POST — does its own work (activate the account, record the
 * approval) and then calls this in the same request. The key travels out
 * bound into that route's URL via `{resumeKey}` and comes back to the host,
 * never to workflow's own HTTP surface.
 *
 * That is the whole reason it is exported here rather than left as a route: a
 * resume is a step in the host's transaction, not a separate thing a client
 * is trusted to trigger.
 *
 * Throws with `err.code` set, which is what a host should branch on:
 *
 *   RESUME_KEY_INVALID    no live key — already used, unknown, or the run is
 *                         gone. NORMAL for a host route that also serves
 *                         users who never came from a workflow: catch it and
 *                         carry on with your own work.
 *   RESUME_KEY_NOT_READY  the key is real but its step has not parked yet
 *                         (the action that delivers it is still running).
 *                         Nothing is consumed — retry shortly.
 *
 * Requires startEngine() (or the API's registerWorkflow(), which calls it) to have run in this process: it is what
 * connects workflow's database, and this reads through that same connection.
 * Needs no ambient tenant context — the run carries its own mtIds and this
 * re-enters them itself.
 *
 * @param {string} key    the value bound into the step as {resumeKey}
 * @param {object} [output]  merged into the wait step's output, so later
 *   steps can read it as {steps.<stepKey>.output.<name>}
 * @param {object} [opts]
 * @param {'success'|'failed'} [opts.status]  resolve the step as FAILED rather
 *   than succeeded — from there the step's own `onError` decides, defaulting
 *   to stopping the run. Omit for success, which is what every caller that
 *   predates this means (an approval click, a confirmation link).
 * @param {object} [opts.error]  recorded on the step run when status is
 *   'failed'.
 * @returns {Promise<{ runId: string, stepKey: string, status: string }>}
 */
async function resumeByKey(key, output, opts) {
  return workflowRunner.resumeByKey(key, output, opts);
}

// REQUIRED ONLY IF YOU USE STEPS THAT CALL SOMETHING OUTSIDE THIS PROCESS —
// today that is `job-run`. Kept as its own list, the same way @xeplr/email
// separates `requiredEnv` (sending) from `templatesRequiredEnv` (the template
// store): a host that only runs self-contained workflows is never made to
// configure something it does not use.
//
// WORKFLOW_PUBLIC_URL is the base a CALLER can reach this service on, mount
// path included — https://bi.example.com/workflow for an embedded mount. It is
// what {resumeUrl} is built from, so a step can hand a job an address to
// report back to.
//
// NOT DEFAULTED, and that is the point of it being here rather than having a
// fallback: a wrong-but-present address gives a job somewhere to POST that
// nothing is listening on, so the run waits forever on work that actually
// finished. Unset, {resumeUrl} is null and job-run refuses by name before
// starting anything.
var callbackRequiredEnv = [
  'WORKFLOW_PUBLIC_URL'
];

module.exports = {
  startEngine: startEngine,
  resumeByKey: resumeByKey,
  embedRequiredEnv: embedRequiredEnv,
  callbackRequiredEnv: callbackRequiredEnv,
  MIGRATIONS_DIR: MIGRATIONS_DIR,
  TENANT_MIGRATIONS_DIR: TENANT_MIGRATIONS_DIR,

  // The parts the API (and a host's own routes) build on.
  db: connectDb,
  actionCatalog: actionCatalog,
  envExposed: envExposed,
  runner: workflowRunner,
  flows: flows,
  // A record going through a workflow (0029): start, runChanged, forSubject, get, list.
  cases: cases,
  // Default ('*') and per-tenant copies of a workflow: which one a request means.
  scopes: scopes,
  // What starts a workflow: the registry of kinds (manual, api, schedule,
  // job — and a host's own via registerTrigger), the watch check, and what
  // a trigger last did.
  triggers: triggers,
  registerTrigger: triggers.registerTrigger,
  // Another system posts to an address and a run starts (lib/hooks.js):
  // the API's public route calls receiveHook; a host that knows its own
  // addresses (one workflow, many senders) registers a hook source.
  hooks: require('./lib/hooks'),
  receiveHook: require('./lib/hooks').receive,
  runHookAgain: require('./lib/hooks').runAgain,
  registerHookSource: require('./lib/hooks').registerHookSource,
  // A workflow the host ships in code and keeps as described (lib/kept.js).
  keepWorkflow: require('./lib/kept').keepWorkflow,
  // Jobs as steps and as triggers. A host with @xeplr/jobs passes jobs'
  // onFinish to jobFinished, so a finished job starts the workflows it
  // triggers and resumes the step that started it.
  jobs: jobs,
  jobFinished: jobs.jobFinished,
  // Jobs as the clock (lib/schedules.js): the two actions a host registers
  // with its jobs — `workflow-scheduled` (starts a workflow on its schedule)
  // and `workflow-due` (sweep(), every minute) — and the system job's spec.
  schedules: schedules,
  jobActions: schedules.jobActions,
  // An arrow's `when` ({ field, op, value }) → the engine's condition node.
  conditions: require('./lib/conditions'),
  // The due work (sweep() runs one pass now — the system job calls it) and the
  // steps a run reads.
  recovery: recovery,
  // A Wait step's wake-ups (lib/waits.js): wakeDue() — run by the sweep, or
  // by a host's own job when the sweep is off.
  waits: require('./lib/waits'),
  // What people answer: the inbox, claim, answer, reassign (lib/tasks.js).
  tasks: tasks,
  notices: notices,
  versions: versions,
  xcfgSetup: xcfgSetup,
  auth: require('./lib/auth')
};
