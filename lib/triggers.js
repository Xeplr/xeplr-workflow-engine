// TRIGGERS — WHAT STARTS A WORKFLOW, FOR EVERY KIND OF START.
//
// A workflow's `trigger` (0014) says what is supposed to start it. This module
// is what acts on it: one registry of kinds, the same way actions are one
// registry of steps. A kind is a name and up to three functions:
//
//   validate(trigger)  → the trigger normalised, or throws naming the problem
//   due(trigger, from) → for a kind that LOOKS every so often (file, email):
//                        the next moment it looks after `from` (Date)
//   check(trigger, state) → what such a kind finds there
//   matches(trigger, event) → for a kind that fires on an event: whether this
//                        event is the one it waits for
//
// Built in: manual and api (nothing to arm — someone or something calls the
// run), schedule (a cron expression, run as a job of @xeplr/jobs — see
// lib/schedules.js), job (a job finished), and file and
// email (each new file in a folder, or email in a mailbox, starts a run). A
// host can register its own with registerTrigger().
//
// THE SAME RULES FOR EVERY KIND:
//   * only a PUBLISHED workflow fires; a draft never does
//   * `enabled: false` switches a trigger off without losing it
//   * a run is started with what fired it as `triggerData`, which steps read
//     as {trigger.*} ({trigger.status}, {trigger.window.from}, {trigger.dueAt})
//   * every fire and every skip is recorded on workflow_trigger_states, so
//     "when did it last run, when is it next due, why did it not start" is a
//     row, not a log search
var { runWithMt } = require('@xeplr/db');
var { generateId } = require('@xeplr/utils/lib/helpers');
// cron-parser 5 (CronExpressionParser.parse; 4's parseExpression is gone — GHSA-r9w7-75q6-r884).
var { CronExpressionParser } = require('cron-parser');
var { resolveAll } = require('@xeplr/schema-handler');
var db = require('./db');

var KINDS = {};
var JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,25}$/;
var JOB_WHEN = ['success', 'failed', 'finished'];

// A model validation error by NAME (as Objection's is), so the generic save
// route answers it as one — 422 with the reason under `fields.trigger` —
// rather than as a server error. status/code are for callers of the engine.
function invalid(message) {
  var err = new Error(message);
  err.name = 'ValidationError';
  err.type = 'ModelValidation';
  err.data = { trigger: [{ message: message, keyword: 'trigger' }] };
  err.statusCode = 400;
  err.status = 400;
  err.code = 'TRIGGER_INVALID';
  return err;
}

/** Add (or replace) a kind of trigger. */
function registerTrigger(kind, def) {
  if (!kind || typeof kind !== 'string') throw new Error('registerTrigger: a kind name is required');
  KINDS[kind] = Object.assign({ kind: kind }, def || {});
}

function kinds() { return Object.keys(KINDS); }

/**
 * Every kind, as a designer offers it: { kind, label, description, fields }.
 * `fields` is what the form asks for ({ name, label, placeholder?, help?,
 * required?, options? }). A designer builds its trigger form from this rather
 * than from its own list, so it never offers a kind this engine refuses.
 */
function catalog() {
  return Object.keys(KINDS).map(function(k) {
    var d = KINDS[k];
    return { kind: k, label: d.label || k, description: d.description || '', fields: d.fields || [] };
  });
}

function common(trigger) {
  var out = { kind: trigger.kind };
  if (trigger.enabled === false) out.enabled = false;
  // WHAT THE RUN IS GIVEN, for a workflow that asks for inputs: each value a
  // template over what fired it, e.g. { month: "{trigger.window.from|date:YYYY-MM}" }.
  // Without it a run started by a trigger had no inputs, and a workflow with a
  // required one was refused every time it fired.
  if (trigger.params !== undefined && trigger.params !== null) {
    if (typeof trigger.params !== 'object' || Array.isArray(trigger.params)) {
      throw invalid('`params` gives the run its inputs: an object such as { "month": "{trigger.window.from|date:YYYY-MM}" }.');
    }
    out.params = trigger.params;
  }
  return out;
}

// THE PERIOD A SCHEDULED RUN IS FOR, as a window: from (included) and to (not
// included), the shape a job hands on. Worked out in the trigger's time zone,
// because "last month" begins at midnight where the business is, not in UTC.
var PERIODS = ['previous-day', 'previous-month', 'previous-quarter', 'previous-year', 'current-month', 'since-last-success'];
// "Since the last successful run": not a calendar period worked out here, but
// the window the schedule's job hands over (@xeplr/jobs' coveredTo → now),
// counted as loaded only when the run succeeds (lib/schedules.js).
var SINCE_LAST_SUCCESS = 'since-last-success';

/** The calendar parts of an instant in `zone` (or the server's own). */
function partsIn(date, zone) {
  if (!zone) return { y: date.getFullYear(), m: date.getMonth() + 1, d: date.getDate() };
  var p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric' })
    .formatToParts(date).forEach(function(x) { p[x.type] = x.value; });
  return { y: +p.year, m: +p.month, d: +p.day };
}

/** Midnight at the start of y-m-d in `zone`, as an instant. */
function midnight(y, m, d, zone) {
  var guess = Date.UTC(y, m - 1, d);
  if (!zone) return new Date(y, m - 1, d);
  // The zone's offset at that moment: what UTC time reads as 00:00 there.
  var at = new Date(guess);
  var p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
    .formatToParts(at).forEach(function(x) { p[x.type] = x.value; });
  var shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  return new Date(guess - (shown - guess));
}

/** { from, to } for `period`, around the instant `at`. */
function windowFor(period, at, zone) {
  var t = partsIn(at, zone);
  var from, to;
  if (period === 'previous-day') { from = [t.y, t.m, t.d - 1]; to = [t.y, t.m, t.d]; }
  else if (period === 'previous-month') { from = [t.y, t.m - 1, 1]; to = [t.y, t.m, 1]; }
  else if (period === 'current-month') { from = [t.y, t.m, 1]; to = [t.y, t.m + 1, 1]; }
  else if (period === 'previous-quarter') { var q = Math.floor((t.m - 1) / 3) * 3 + 1; from = [t.y, q - 3, 1]; to = [t.y, q, 1]; }
  else if (period === 'previous-year') { from = [t.y - 1, 1, 1]; to = [t.y, 1, 1]; }
  else return null;
  // Normalise month/day overflow (month 0, day 0) through a plain date.
  function norm(a) { var x = new Date(Date.UTC(a[0], a[1] - 1, a[2])); return [x.getUTCFullYear(), x.getUTCMonth() + 1, x.getUTCDate()]; }
  var f = norm(from); var e = norm(to);
  return { from: midnight(f[0], f[1], f[2], zone).toISOString(), to: midnight(e[0], e[1], e[2], zone).toISOString() };
}

registerTrigger('manual', {
  label: 'Someone presses Start',
  description: 'Someone presses Start.',
  fields: [],
  validate: common
});

registerTrigger('api', {
  label: 'Another system calls it',
  description: 'Another system starts it through the API.',
  fields: [],
  validate: common
});

// ANOTHER SYSTEM POSTS TO THIS WORKFLOW'S OWN ADDRESS, /public/hooks/<hookId>
// (lib/hooks.js). The id is minted the first time the trigger is saved and
// kept after: it is the address, so changing it would cut every sender off.
// What was posted is {trigger.body}.
registerTrigger('hook', {
  label: 'Another system posts to its address',
  description: 'Another system posts JSON to this workflow\'s own address — no sign-in; the address is long and random. Steps read what was posted as {trigger.body}.',
  fields: [
    { name: 'secret', label: 'Secret', help: 'Optional. Senders put it in the X-Hook-Secret header; a call without it is refused.' }
  ],
  validate: function(trigger) {
    var out = common(trigger);
    var id = trigger.hookId === undefined || trigger.hookId === null || trigger.hookId === '' ? require('./hooks').newHookId() : String(trigger.hookId);
    if (!require('./hooks').HOOK_ID.test(id)) throw invalid('A hook id is 16 to 64 letters, digits, - or _.');
    out.hookId = id;
    var secret = trigger.secret === undefined || trigger.secret === null ? '' : String(trigger.secret).trim();
    if (secret) out.secret = secret.slice(0, 200);
    return out;
  }
});

registerTrigger('schedule', {
  label: 'On a schedule',
  description: 'On a schedule — a cron expression, e.g. "0 9 * * 1" for Mondays at 9.',
  fields: [
    { name: 'cron', label: 'When', placeholder: '0 9 * * 1', help: 'Minute hour day month weekday', required: true },
    { name: 'timezone', label: 'Time zone', placeholder: 'Asia/Kolkata', help: 'Empty: the server\'s' },
    { name: 'period', label: 'For the period', options: [
      { value: '', label: 'no period' },
      { value: 'previous-day', label: 'the day before' }, { value: 'previous-month', label: 'the month before' },
      { value: 'previous-quarter', label: 'the quarter before' }, { value: 'previous-year', label: 'the year before' },
      { value: 'current-month', label: 'this month' },
      { value: 'since-last-success', label: 'since the last successful run' }
    ], help: 'Steps read it as {trigger.window.from} and {trigger.window.to}. "Since the last successful run": ' +
      'from where the last run that succeeded stopped, up to now; a run that fails leaves it there, so the next one loads it again.' }
  ],
  validate: function(trigger) {
    var cron = String(trigger.cron == null ? '' : trigger.cron).trim();
    if (!cron) throw invalid('A schedule needs `cron`, e.g. "0 9 * * 1" (Mondays at 9:00).');
    var opts = trigger.timezone ? { tz: String(trigger.timezone) } : undefined;
    try { CronExpressionParser.parse(cron, opts); } catch (e) {
      throw invalid('"' + cron + '" is not a cron expression this can read: ' + e.message);
    }
    // A zone cron-parser cannot read parses, then fails at the first next():
    // asked here, so a misspelt zone is refused on save, not at 9:00.
    if (trigger.timezone) {
      try { new Intl.DateTimeFormat('en-GB', { timeZone: String(trigger.timezone) }); } catch (e) {
        throw invalid('"' + trigger.timezone + '" is not a time zone. Use a name such as Asia/Kolkata, or leave it empty for the server\'s.');
      }
    }
    // RUN BY @xeplr/jobs, the one clock (lib/schedules.js): a host that has
    // not connected it would save a schedule nothing ever runs — refused in
    // words instead.
    if (!require('./jobs').scheduleKeeper()) {
      throw invalid('A schedule is run by the jobs scheduler, and this install has not connected it ' +
        '(startEngine\'s keepSchedule). Start the workflow by hand, or connect @xeplr/jobs.');
    }
    var out = common(trigger);
    out.cron = cron;
    if (trigger.timezone) out.timezone = String(trigger.timezone);
    if (trigger.period) {
      if (PERIODS.indexOf(trigger.period) === -1) throw invalid('`period` is one of ' + PERIODS.join(', ') + ', not "' + trigger.period + '".');
      out.period = trigger.period;
      // The job has to hear how the run ended, or it would count the period
      // as loaded the moment the run starts.
      if (out.period === SINCE_LAST_SUCCESS && !require('./jobs').jobFinisher()) {
        throw invalid('"Since the last successful run" needs the jobs scheduler to hear how each run ends, and this ' +
          'install has not connected that (startEngine\'s finishJob = @xeplr/jobs\' finishHandedOff, jobs 3.7+). Pick a period instead.');
      }
    }
    return out;
  }
  // No `due`: a schedule is a job (lib/schedules.js). Saving the workflow
  // keeps that job, and the job starts the run.
});

registerTrigger('job', {
  label: 'A job finishes',
  description: 'When a job finishes — successfully, with a failure, or either way.',
  fields: [
    { name: 'jobId', label: 'Job', placeholder: 'the job\'s id', required: true },
    { name: 'when', label: 'When it', options: [
      { value: 'success', label: 'succeeds' }, { value: 'failed', label: 'fails' }, { value: 'finished', label: 'finishes either way' }
    ] }
  ],
  validate: function(trigger) {
    var jobId = String(trigger.jobId == null ? '' : trigger.jobId).trim();
    if (!jobId) throw invalid('A job trigger needs `jobId`: the job whose finish starts this workflow.');
    if (!JOB_ID_PATTERN.test(jobId)) throw invalid('"' + jobId + '" is not a job id.');
    var when = trigger.when == null ? 'success' : String(trigger.when);
    if (JOB_WHEN.indexOf(when) === -1) {
      throw invalid('`when` must be one of ' + JOB_WHEN.join(', ') + ' — got "' + when + '".');
    }
    var out = common(trigger);
    out.jobId = jobId;
    out.when = when;
    return out;
  },
  matches: function(trigger, event) {
    if (!event || event.jobId !== trigger.jobId) return false;
    if (trigger.when === 'finished') return true;
    return event.status === trigger.when;
  }
});

// ── watch kinds: a file or an email arrives ─────────────────────────────
//
// "Start when a file arrives / an email arrives": every so often the folder or
// the mailbox is looked at, and EACH new file or message starts a run of its
// own, with it as {trigger.file} / {trigger.email}. A kind that looks (`due`,
// so the engine's due work — sweep(), run by the jobs scheduler every minute —
// looks when it is time, claimed by its due time so two processes look once)
// with a `check` that says what is there.
//
// New means not started before: what was found is remembered on the trigger's
// state (`seen`), so a file left in the folder does not start a run at every
// look. The first look only notes what is already there — publishing a
// workflow never starts a run for every file that was waiting before it.
var SEEN_KEPT = 500;
var DEFAULT_EVERY_MINUTES = 5;

function everyMinutes(trigger) {
  var n = Number(trigger.checkEveryMinutes || DEFAULT_EVERY_MINUTES);
  return isFinite(n) && n >= 1 ? n : DEFAULT_EVERY_MINUTES;
}

function watchDue(trigger, from) {
  return new Date(from.getTime() + everyMinutes(trigger) * 60000);
}

function checkEvery(trigger, out) {
  if (trigger.checkEveryMinutes !== undefined && trigger.checkEveryMinutes !== null && trigger.checkEveryMinutes !== '') {
    var n = Number(trigger.checkEveryMinutes);
    if (!isFinite(n) || n < 1) throw invalid('Check every is a number of minutes, 1 or more.');
    out.checkEveryMinutes = n;
  }
  return out;
}

var EVERY_FIELD = { name: 'checkEveryMinutes', label: 'Look every (minutes)', placeholder: String(DEFAULT_EVERY_MINUTES) };

registerTrigger('file', {
  label: 'A file arrives',
  description: 'Starts a run for each new file that appears in a folder.',
  fields: [
    { name: 'folder', label: 'In the folder', placeholder: 'bank/inbox', required: true },
    { name: 'named', label: 'Named like', placeholder: '*.csv', help: 'Optional' },
    EVERY_FIELD
  ],
  validate: function(trigger) {
    var folder = String(trigger.folder == null ? '' : trigger.folder).trim();
    if (!folder) throw invalid('A file trigger needs the folder to look in.');
    var out = common(trigger);
    out.folder = folder;
    if (trigger.named) out.named = String(trigger.named).trim();
    return checkEvery(trigger, out);
  },
  due: watchDue,
  check: async function(trigger) {
    var input = { folder: trigger.folder, sort: 'oldest' };
    if (trigger.named) input.pattern = trigger.named;
    var result = await require('./workflowRunner').runCheck('file-list', input, 'A file arrives');
    if (result.status !== 'success') throw new Error((result.error && result.error.message) || 'The folder could not be read');
    return ((result.output && result.output.files) || []).map(function(f) {
      return { key: f.path + '|' + f.modifiedAt + '|' + f.size, data: { file: f } };
    });
  }
});

registerTrigger('email', {
  label: 'An email arrives',
  description: 'Starts a run for each new email in the app\'s own mailbox.',
  fields: [
    { name: 'fromContains', label: 'From', placeholder: 'supplier.com', help: 'Optional: part of the sender\'s address' },
    { name: 'subjectContains', label: 'Subject has', placeholder: 'Quotation', help: 'Optional' },
    { name: 'mailboxFolder', label: 'Mail folder', placeholder: 'INBOX' },
    EVERY_FIELD
  ],
  validate: function(trigger) {
    var out = common(trigger);
    ['fromContains', 'subjectContains', 'mailboxFolder'].forEach(function(k) {
      if (trigger[k] !== undefined && trigger[k] !== null && String(trigger[k]).trim()) out[k] = String(trigger[k]).trim();
    });
    return checkEvery(trigger, out);
  },
  due: watchDue,
  check: async function(trigger, state) {
    // Only mail since the last look (a little overlap, `seen` drops repeats).
    var since = state && state.lastCheckedAt ? new Date(new Date(state.lastCheckedAt).getTime() - 3600000).toISOString() : new Date().toISOString();
    var input = { folder: trigger.mailboxFolder || 'INBOX', since: since, limit: 50 };
    if (trigger.fromContains) input.from_contains = trigger.fromContains;
    if (trigger.subjectContains) input.subject_contains = trigger.subjectContains;
    var result = await require('./workflowRunner').runCheck('email-read', input, 'An email arrives');
    if (result.status !== 'success') throw new Error((result.error && result.error.message) || 'The mailbox could not be read');
    return ((result.output && result.output.messages) || []).map(function(m) {
      return { key: String(m.messageId || m.uid || [m.from, m.subject, m.date].join('|')), data: { email: m } };
    });
  }
});

/**
 * A workflow's trigger, checked and normalised. null/undefined stays null
 * ("started however it is called"). Throws a 400 naming the problem.
 */
function validate(trigger) {
  if (trigger === null || trigger === undefined) return null;
  if (typeof trigger !== 'object' || Array.isArray(trigger)) {
    throw invalid('`trigger` must be an object such as { "kind": "schedule", "cron": "0 9 * * 1" }.');
  }
  var def = KINDS[trigger.kind];
  if (!def) throw invalid('"' + trigger.kind + '" is not a kind of trigger. Kinds: ' + kinds().join(', ') + '.');
  return def.validate ? def.validate(trigger) : common(trigger);
}

function isOn(workflow) {
  return Boolean(workflow && workflow.status === 'published' && workflow.trigger &&
    workflow.trigger.enabled !== false && KINDS[workflow.trigger.kind]);
}

function mtOf(row) {
  return { mtId1: row.mtId1 || null, mtId2: row.mtId2 || null, mtId3: row.mtId3 || null, mtId4: row.mtId4 || null };
}

// ── the record of what each trigger did ─────────────────────────────────

async function stateOf(workflowId) {
  return db.model('WorkflowTriggerState').query().where({ workflowId: workflowId }).first();
}

async function writeState(workflow, patch) {
  var State = db.model('WorkflowTriggerState');
  var row = await stateOf(workflow.id);
  var values = Object.assign({ kind: workflow.trigger ? workflow.trigger.kind : null }, patch);
  if (row) return State.query().patchAndFetchById(row.id, values);
  return State.query().insert(Object.assign({ id: generateId(), workflowId: workflow.id }, values));
}

/**
 * Start a run because a trigger fired, inside the workflow's own tenant
 * context. A run that cannot start (a required parameter nobody supplies, no
 * steps) is recorded as a skip with the reason, never thrown at the caller —
 * a finished job must not fail because a workflow after it is broken.
 */
async function fire(workflow, triggerData) {
  var runner = require('./workflowRunner');
  return runWithMt(mtOf(workflow), async function() {
    try {
      // The run's inputs from the trigger's `params`, each a template over
      // what fired it ({trigger.window.from|date:YYYY-MM}).
      var params = workflow.trigger.params
        ? resolveAll(workflow.trigger.params, { trigger: triggerData })
        : {};
      var run = await runner.startRun(workflow.id, params, { trigger: workflow.trigger.kind, triggerData: triggerData });
      await writeState(workflow, { lastFiredAt: new Date().toISOString(), lastRunId: run && run.id });
      return { fired: true, runId: run && run.id };
    } catch (err) {
      await writeState(workflow, { lastSkippedAt: new Date().toISOString(), lastSkipReason: err.message });
      return { fired: false, reason: err.message };
    }
  });
}

// ── event kinds: a job finished ─────────────────────────────────────────

// A chain of jobs longer than this is a loop nobody drew on purpose.
var MAX_DEPTH = 25;

/**
 * An event happened (today: a job finished). Every published, enabled
 * workflow whose trigger is of `kind` and matches it starts, in the caller's
 * tenant context — the event's own. Returns what each one did.
 */
async function emit(kind, event) {
  var def = KINDS[kind];
  if (!def || !def.matches) return [];
  var rows = await db.model('Workflow').query()
    .where({ status: 'published' })
    .whereRaw("\"trigger\"->>'kind' = ?", [kind]);
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var w = rows[i];
    if (!isOn(w) || !def.matches(w.trigger, event)) continue;
    var r = await fire(w, Object.assign({ kind: kind }, event));
    out.push(Object.assign({ workflowId: w.id }, r));
  }
  return out;
}

// ── watch kinds: looking when it is time ────────────────────────────────

/**
 * One look at every watch trigger that is due (a file or an email arrives),
 * across every tenant. Part of the engine's due work (lib/recovery.js sweep),
 * which the jobs scheduler runs every minute — no timer here. Rows are picked
 * unscoped (there is no request, so no tenant) and each run is started in its
 * own workflow's context.
 *
 * A trigger seen for the first time, or whose settings changed, is given its
 * next look and only notes what is already there — so publishing a workflow
 * never starts a run for every file that was waiting. A due one is CLAIMED by
 * moving its due time forward with a conditional update; only the process
 * whose update landed looks, so two processes start each run once.
 *
 * `now` is for tests; production passes nothing.
 */
async function checkWatches(now) {
  now = now || new Date();
  var timed = kinds().filter(function(k) { return KINDS[k].due && KINDS[k].check; });
  if (!timed.length) return [];
  var Workflow = db.model('Workflow');
  var State = db.model('WorkflowTriggerState');
  var rows = await Workflow.unscopedQuery()
    .where({ status: 'published', isActive: true })
    .whereRaw("\"trigger\"->>'kind' in (" + timed.map(function() { return '?'; }).join(',') + ')', timed);
  var fired = [];
  for (var i = 0; i < rows.length; i++) {
    var w = rows[i];
    if (!isOn(w)) continue;
    var def = KINDS[w.trigger.kind];
    var settings = JSON.stringify(w.trigger);
    await runWithMt(mtOf(w), async function() {
      var state = await stateOf(w.id);
      if (!state || !state.nextDueAt || state.settings !== settings) {
        var first = { settings: settings, nextDueAt: def.due(w.trigger, now).toISOString() };
        // A watch notes what is already there, so it starts runs for what
        // arrives from now on — never for everything that was waiting.
        try {
          first.seen = (await def.check(w.trigger, state)).map(function(f) { return f.key; }).slice(-SEEN_KEPT);
          first.lastCheckedAt = now.toISOString();
        } catch (err) {
          first.lastSkippedAt = now.toISOString();
          first.lastSkipReason = err.message;
        }
        await writeState(w, first);
        return;
      }
      var dueAt = new Date(state.nextDueAt);
      if (dueAt > now) return;
      var next = def.due(w.trigger, now).toISOString();
      var claimed = await State.query()
        .where({ id: state.id, nextDueAt: state.nextDueAt })
        .patch({ nextDueAt: next });
      if (!claimed) return;
      var found;
      try {
        found = await def.check(w.trigger, state);
      } catch (err) {
        await writeState(w, { lastCheckedAt: now.toISOString(), lastSkippedAt: now.toISOString(), lastSkipReason: err.message });
        return;
      }
      var seen = (state.seen || []).slice();
      var fresh = found.filter(function(f) { return seen.indexOf(f.key) === -1; });
      // Remembered BEFORE the runs start: a run that fails must not be
      // started again for the same file at the next look.
      fresh.forEach(function(f) { seen.push(f.key); });
      await writeState(w, { seen: seen.slice(-SEEN_KEPT), lastCheckedAt: now.toISOString() });
      for (var j = 0; j < fresh.length; j++) {
        var r = await fire(w, Object.assign({ kind: w.trigger.kind, firedAt: now.toISOString() }, fresh[j].data));
        fired.push(Object.assign({ workflowId: w.id }, r));
      }
    });
  }
  return fired;
}

/** What a workflow's trigger is and what it last did — for a screen. */
async function describe(workflow) {
  var state = workflow ? await stateOf(workflow.id) : null;
  return {
    trigger: (workflow && workflow.trigger) || null,
    on: isOn(workflow),
    lastFiredAt: (state && state.lastFiredAt) || null,
    lastRunId: (state && state.lastRunId) || null,
    lastSkippedAt: (state && state.lastSkippedAt) || null,
    lastSkipReason: (state && state.lastSkipReason) || null,
    nextDueAt: (state && isOn(workflow) && state.nextDueAt) || null
  };
}

module.exports = {
  registerTrigger: registerTrigger,
  kinds: kinds,
  catalog: catalog,
  validate: validate,
  isOn: isOn,
  fire: fire,
  emit: emit,
  checkWatches: checkWatches,
  describe: describe,
  MAX_DEPTH: MAX_DEPTH,
  JOB_WHEN: JOB_WHEN,
  PERIODS: PERIODS,
  SINCE_LAST_SUCCESS: SINCE_LAST_SUCCESS,
  windowFor: windowFor
};
