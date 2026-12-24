// WHAT THIS PRODUCT CAN BIND TOGETHER.
//
// @xeplr/actions ships the actions; this file decides which of them THIS app
// offers, and registers them once at startup (see bin/www). Whatever a workflow
// step turns out to be, it will name one of these — so the registry is
// populated before the first request rather than lazily.
//
// A deliberate WHITELIST rather than "register everything the package exports",
// for two reasons. Some built-ins are more dangerous than others —
// spawnProgram runs arbitrary executables — and offering one should be a
// decision somebody made, visible in a diff, not a side effect of upgrading a
// dependency. And several entries in that package are PLACEHOLDERS: modules
// with a comment saying the implementation is pending and nothing else in them.
// Registering one would put a name in the catalog, draw it in the step picker,
// and fail at the moment somebody relied on it.
//
// So the list below is names this app WANTS, and readiness is checked against
// the package rather than assumed. A name that is not ready yet stays in the
// list, out of the catalog, and lands the day the package implements it.
var actions = require('@xeplr/actions');
var xcfgSetup = require('../db/xcfgSetup');

// The keys on @xeplr/actions' `builtins`, not the action names — those are
// kebab-case and assigned by the modules themselves (`dbFetch` registers as
// `db-fetch`). Naming the export is what makes this list checkable.
var WANTED = [
  'dbFetch',
  'dbPush',
  'dbQuery',
  // Calling a procedure is its own step now — it used to be reachable only by
  // running a movement, which meant a procedure that returns nothing could not
  // be run at all.
  'dbProcedure',
  'dbListTables',
  'dbListViews',
  'dbListProcedures',
  'dbListColumns',
  // Call another system's API, signing in with a saved API connection.
  'httpRequest',

  // Files, only inside the tenant's own folder under XEPLR_DATA_DIR: list a folder
  // ("is it there?"), read one into rows, move or copy one, delete one.
  // fileDelete is permanent — no trash — like emailDelete below; fileMove to a
  // "processed" folder is the reversible one. Not in SAFE_TO_RETRY: a crash
  // mid-delete stops the run for a person, as any step with an effect does.
  'fileList',
  'fileRead',
  'fileMove',
  'fileDelete',

  // The step between steps: filter, pick and compute columns, sort, render a
  // table. And rows to a CSV, Excel or PDF file. Both were built for
  // workflows and never listed here, so neither could be picked.
  'dataOperation',
  'exportTable',

  // Email. The five inbound ones are what a workflow monitors a mailbox with;
  // emailSend is also what a `wait` step uses to deliver its own resume link
  // (see workflowRunner's mintResumeKey — the key is available to the step's
  // own action as {resumeKey}).
  //
  // emailDelete is offered but worth knowing about: it is a permanent expunge,
  // not a move to Trash. emailMove to a trash folder is the reversible one.
  'emailRead',
  'emailMove',
  'emailDelete',
  'emailDownloadEmail',
  'emailDownloadAttachments',
  'sendEmail',
  // Who opened, clicked or answered a Send step's email (needs actions 2.32).
  'emailResults',

  // Slack: a message designed in @xeplr/ui-factory's Slack designer, filled
  // with data and posted through a saved Slack connection (a bot or a
  // webhook) — one message, or several lines each with its own channel and
  // "only when". It posts, so it is not in SAFE_TO_RETRY.
  'slackSend',

  // A designed message (a text design, or a Slack design) filled with data
  // and posted by the sender each line names — senders are plugins
  // (@xeplr/actions registerSender). It posts: not in SAFE_TO_RETRY.
  'notify',
  // The senders for notify. Registered with an `event` ('notify'), so
  // catalog() never offers them as steps — notify calls them by name:
  // Slack, an email through the install's mail service, another system's API,
  // the whole call to an app's own action (event 'call'), WhatsApp.
  // Each only when the installed @xeplr/actions has it (email, api: 2.16+;
  // action: 2.20+; database: 2.21+; whatsapp: later).
  'notifySlack',
  'notifyEmail',
  'notifyApi',
  'notifyAction',
  'notifyWhatsapp',
  'notifyDatabase'
];

// THIS APP'S OWN ACTIONS — not from @xeplr/actions, and not placeholders.
//
// Glue between two products, which is exactly why it is not in the shared
// action library: @xeplr/actions must not learn what a job is. Registered the
// same way and appearing in the same catalog, so the step editor needs no
// notion that some actions come from here and some from there.
var LOCAL = [
  require('./actions/jobRun'),
  // A step that only branches: its arrows hold the conditions.
  require('./actions/decide'),
  // What this workflow knows from its earlier runs ("September is done").
  require('./actions/memory').remember,
  require('./actions/memory').recall,
  // A person fills in a screen; the run waits for them (a wait step).
  require('./actions/screenShow'),
  // One or more people approve; the run waits for the rule (a wait step).
  require('./actions/approval'),
  // Wait until a time, a date, or something arriving (a wait step).
  require('./actions/wait')
];

// REGISTERED BUT NOT OFFERED.
//
// An action a step can legitimately name, that no author should ever pick off
// a palette. The registry must have it — the engine resolves a step's
// actionName through the registry, so a step naming an unregistered action
// cannot run at all — but catalog() leaves it out, because the only thing that
// knows how to build one of these steps is the facade that owns them.
//
// `screen-show` was, while nothing outside the screens-flow
// facade could show a screen or resume one: dropped onto an ordinary canvas
// it parked its run forever. Now a host lists what is waiting
// (GET /flows/waiting) and answers it (POST /flows/runs/:id/submit), so it is
// offered like any step (LOCAL, below).
var HIDDEN = [
  // What a step's own job runs to make the step keep checking (lib/actions/poll.js).
  require('./actions/poll')
];

var HIDDEN_NAMES = HIDDEN.map(function(def) { return def.name; });
var JOB_ONLY = ['workflow-scheduled', 'workflow-due'];

// Needs the control-plane connection to record what moved where, so it is
// registered separately once xcfgSetup has resolved.
var WANTED_WITH_META = ['fileUpload'];

// DELIBERATELY ABSENT: spawnProgram. It runs arbitrary executables, which is a
// different kind of permission from "call an HTTP endpoint" — named here so
// that leaving it out reads as a decision rather than an oversight.

/** A module the registry will actually accept, as opposed to a placeholder. */
function isReady(def) {
  return Boolean(def && typeof def.execute === 'function' && def.name);
}

function offer(key, def, registered, skipped) {
  if (!isReady(def)) { skipped.push(key); return; }
  actions.register(def);
  registered.push(def.name);
}

/**
 * Registers this app's actions and returns their names.
 *
 * Idempotent — @xeplr/actions' register() overwrites by name, so calling this
 * twice leaves the registry in the same state rather than doubling it.
 */
function registerAll() {
  var registered = [];
  var skipped = [];

  WANTED.forEach(function(key) {
    offer(key, actions.builtins[key], registered, skipped);
  });

  LOCAL.forEach(function(def) {
    offer(def.name, def, registered, skipped);
  });

  // Same registration, no catalog entry — see HIDDEN.
  HIDDEN.forEach(function(def) {
    offer(def.name, def, registered, skipped);
  });

  WANTED_WITH_META.forEach(function(key) {
    var entry = actions.builtins[key];
    // Factory-shaped in some versions, a plain module in others. Both are
    // handled rather than asserted, because which one it is is the package's
    // business and not worth breaking a boot over.
    //
    // Guarded because reading xcfgSetup.metaStore THROWS when the
    // control-plane connection was never established — which is a real state
    // for an embedded host (see registerWorkflow, where xeplr_configs is
    // best-effort). Losing one action to that is correct; losing the whole
    // catalog, and with it every other action, is not.
    try {
      var def = typeof entry === 'function' ? entry({ metaKnex: xcfgSetup.metaStore }) : entry;
      offer(key, def, registered, skipped);
    } catch (err) {
      console.warn('[actions] ' + key + ' could not be registered: ' + err.message);
      skipped.push(key);
    }
  });

  // Said out loud, once, at startup. A name silently missing from the picker is
  // a bug somebody spends an afternoon on; a line in the boot log is not.
  if (skipped.length) {
    console.warn('[actions] not yet implemented in @xeplr/actions, so not offered: ' + skipped.join(', '));
  }

  return registered;
}

/**
 * The catalog, as the UI needs it: name, description and the INPUT SCHEMA that
 * describes what each one takes.
 *
 * The schema is the point. A step editor told separately what an action accepts
 * is a second description of it, and the day the two disagree the form collects
 * a field the action ignores. Sending the registry's own schema means the form
 * is generated from the thing it is a form for.
 *
 * The EXECUTOR is not sent, and could not usefully be — it is a function, it
 * would not survive JSON, and an endpoint that hands out executors is an
 * endpoint that explains how to bypass itself.
 */
function catalog() {
  return actions.list().filter(function(a) {
    // HIDDEN is registered, so the engine can run a step that names it, and
    // absent here, so no palette ever draws it. Filtered at the point the list
    // leaves the process rather than by not registering it — the two questions
    // ("can this run" and "should anyone pick it") have different answers.
    // A SCREEN FUNCTION (registered with an `event`: beforeSave, decide, …) is
    // not a step — a screen's events and a flow's arrows pick it by name. A
    // palette offering it as a step would run it with the wrong context.
    // A JOB'S OWN ACTION (lib/schedules.js: workflow-scheduled, workflow-due)
    // is what a job runs to start a workflow or do the engine's due work. The
    // host registers it with its jobs, into this same registry; as a step it
    // would start workflows from inside one.
    return HIDDEN_NAMES.indexOf(a.name) === -1 && JOB_ONLY.indexOf(a.name) === -1 && !a.event;
  }).map(function(a) {
    return {
      name: a.name,
      description: a.description,
      inputSchema: a.inputSchema,
      outputSchema: a.outputSchema,
      // Whether its output can be READ before anything runs (its `preview`,
      // @xeplr/actions' previewAction), and for one that writes or sends, its
      // output with example values — so a designer shows a step's output
      // instead of asking somebody to type it.
      preview: Boolean(a.preview),
      example: a.example || null
    };
  });
}

// WHAT MAY RUN AGAIN AFTER A CRASH. A step that was working when its process
// died may or may not have done its work: the email may be sent, the rows
// pushed, the file uploaded. Only steps that read, compute or show are run
// again by the sweeper (lib/recovery.js); anything else stops the run as
// INTERRUPTED for a person to check. Names, for the same reason as WANTED:
// running something twice should be a decision somebody made, visible in a
// diff. A host adds its own read-only actions with allowRetry().
var SAFE_TO_RETRY = [
  'db-fetch', 'db-list-tables', 'db-list-views', 'db-list-procedures', 'db-list-columns',
  'file-list', 'file-read', 'data-operation', 'decide', 'recall', 'screen-show'
];

function allowRetry(names) {
  (Array.isArray(names) ? names : [names]).forEach(function(n) {
    if (n && SAFE_TO_RETRY.indexOf(n) === -1) SAFE_TO_RETRY.push(n);
  });
}

function isSafeToRetry(actionName) {
  return SAFE_TO_RETRY.indexOf(actionName) > -1;
}

// WHAT COUNTS AS FOUND, for a step that keeps checking (workflow_steps.poll).
// Each kind of step knows what it returns, so it says when that is something:
// a list of files that is not empty, messages, rows. Without a rule of its
// own, an output that counts something (count, messageCount, rowCount) found
// something when the count is above zero; otherwise any list in it that is not
// empty is. A host adds its own with foundWhen().
var FOUND = {};

function foundWhen(name, rule) {
  if (name && typeof rule === 'function') FOUND[name] = rule;
}

function isFound(actionName, output) {
  if (FOUND[actionName]) return Boolean(FOUND[actionName](output));
  if (output === null || output === undefined) return false;
  if (typeof output !== 'object') return Boolean(output);
  if (Array.isArray(output)) return output.length > 0;
  var keys = Object.keys(output);
  var counts = keys.filter(function(k) { return /count$/i.test(k) && typeof output[k] === 'number'; });
  if (counts.length) return counts.some(function(k) { return output[k] > 0; });
  return keys.some(function(k) { return Array.isArray(output[k]) && output[k].length > 0; });
}

module.exports = {
  foundWhen: foundWhen,
  isFound: isFound,
  isSafeToRetry: isSafeToRetry,
  allowRetry: allowRetry,
  SAFE_TO_RETRY: SAFE_TO_RETRY,
  registerAll: registerAll,
  catalog: catalog,
  isReady: isReady,
  WANTED: WANTED,
  WANTED_WITH_META: WANTED_WITH_META,
  LOCAL: LOCAL,
  HIDDEN: HIDDEN
};
