// CASES — a record going through a workflow.
//
// A complaint goes through its 8D; an audit through its plan. The app owns the
// record and its screens; the engine owns the order of the steps, who is on
// which, and what is left. A case is the link: the record (a type and an id —
// the engine never joins the app's tables), the flow it follows, and its run.
//
//   start({ subjectType, subjectId, flowKey })
//       finds the flow for this tenant — its own copy, else the default
//       (lib/scopes.js, flows.loadRunnable) — and starts a run of it. The
//       workflow row is decided now and kept: a copy made or changed later
//       moves only cases started after it.
//
//   runChanged(runId)
//       called by the runner each time a case's run settles or ends: the
//       case's current steps and status follow, so a board is one query.
//
// The case rides on the run as its trigger ({ kind: 'case', case: {…} }), so a
// step reads {case.subjectId} from its very first moment — before start() has
// even returned — and nothing in the runner needs to know cases exist beyond
// one call when a run settles.

var { generateId } = require('@xeplr/utils/lib/helpers');
var db = require('./db');
var versions = require('./versions');

var SUBJECT_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

function fail(status, code, message, details) {
  var err = new Error(message);
  err.status = status;
  err.code = code;
  err.details = details || [];
  return err;
}

function isDuplicate(err) {
  var code = err && (err.code || (err.nativeError && err.nativeError.code));
  return code === '23505' || (err && err.name === 'UniqueViolationError');
}

function subjectOf(input, where) {
  var subjectType = String(input.subjectType == null ? '' : input.subjectType).trim();
  var subjectId = String(input.subjectId == null ? '' : input.subjectId).trim();
  if (!SUBJECT_PATTERN.test(subjectType)) throw fail(400, 'CASE_INVALID', where + ': `subjectType` is required — what the record is, e.g. "complaint".');
  if (!SUBJECT_PATTERN.test(subjectId)) throw fail(400, 'CASE_INVALID', where + ': `subjectId` is required — the record\'s id.');
  return { subjectType: subjectType, subjectId: subjectId };
}

/** A case as an app sees it. */
function caseView(row) {
  if (!row) return null;
  return {
    id: row.id,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    flowKey: row.flowKey,
    workflowId: row.workflowId,
    runId: row.runId || null,
    status: row.status,
    currentSteps: row.currentSteps || [],
    assignees: row.assignees || null,
    dueAt: iso(row.dueAt),
    ownerUserId: row.ownerUserId || null,
    reopenedCount: row.reopenedCount || 0,
    openedAt: iso(row.recordCreatedDate),
    closedAt: iso(row.closedAt)
  };
}

/**
 * Start a case: the record goes through the flow `flowKey`.
 *
 * ONE OPEN CASE PER RECORD AND FLOW. Starting again while one is open answers
 * with that one (`started: false`) — an afterSave that runs twice, or two
 * saves at once, never opens a second. Enforced by the database (0029's
 * partial unique index), not only by the read before it.
 *
 * @param {object} input  { subjectType, subjectId, flowKey, params }
 * @param {object} [opts] { user } — who raised it (its owner)
 * @returns {Promise<{ started: boolean, case: object }>}
 */
async function start(input, opts) {
  input = input || {};
  opts = opts || {};
  var subject = subjectOf(input, 'start');
  var flowKey = String(input.flowKey == null ? '' : input.flowKey).trim();
  if (!flowKey) throw fail(400, 'CASE_INVALID', 'start: `flowKey` is required — which flow the record goes through.');

  var open = await openCase(subject, flowKey);
  if (open) return { started: false, case: caseView(open) };

  var flows = require('./flows');
  var flow = await flows.loadRunnable(flowKey);
  if (flow.kind === flows.FLOW_KIND && flow.status !== 'published') {
    throw fail(409, 'FLOW_NOT_PUBLISHED', 'The flow "' + flowKey + '" is still a draft — publish it before cases can start.');
  }

  var ownerUserId = (opts.user && opts.user.id) || null;
  var row;
  try {
    row = await db.model('WorkflowCase').query().insert({
      id: generateId(),
      subjectType: subject.subjectType,
      subjectId: subject.subjectId,
      flowKey: flowKey,
      workflowId: flow.id,
      status: 'open',
      currentSteps: [],
      ownerUserId: ownerUserId,
      reopenedCount: 0
    });
  } catch (err) {
    if (!isDuplicate(err)) throw err;
    return { started: false, case: caseView(await openCase(subject, flowKey)) };
  }

  var about = {
    id: row.id,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    flowKey: flowKey,
    ownerUserId: ownerUserId
  };
  var run;
  try {
    run = await require('./workflowRunner').startRun(flow.id, input.params || {}, {
      user: opts.user,
      trigger: 'case',
      triggerData: { kind: 'case', case: about }
    });
  } catch (err) {
    // A run that never started leaves no case behind: the record can be
    // started again once the cause is fixed.
    await db.model('WorkflowCase').unscopedQuery().deleteById(row.id);
    throw fail(400, err.code || 'CASE_NOT_STARTED', err.message, err.details);
  }

  await db.model('WorkflowCase').unscopedQuery().findById(row.id).patch({ runId: run.id });
  await runChanged(run.id);
  return { started: true, case: caseView(await db.model('WorkflowCase').query().findById(row.id)) };
}

async function openCase(subject, flowKey) {
  return db.model('WorkflowCase').query()
    .where({ subjectType: subject.subjectType, subjectId: subject.subjectId, flowKey: flowKey, status: 'open' })
    .first();
}

var CASE_STATUS = { success: 'done', failed: 'failed' };

/**
 * The run `runId` settled or ended: bring its case up to date — the steps it
 * waits on now, and whether it is over.
 *
 * Read and written UNSCOPED, by ids the run itself carries: the due sweep and
 * a resume from an email arrive with no tenant context, and must still move
 * the board. Nothing here crosses tenants — the case is the run's own.
 */
async function runChanged(runId) {
  var run = await db.model('WorkflowRun').unscopedQuery().findById(runId);
  var caseId = run && run.triggerData && run.triggerData.case && run.triggerData.case.id;
  if (!caseId) return null;

  var waiting = await db.model('WorkflowStepRun').unscopedQuery()
    .where({ runId: runId, status: 'waiting' }).orderBy('recordCreatedDate', 'asc');
  var steps = waiting.length ? await stepsOf(run) : [];
  var byKey = {};
  steps.forEach(function(st) { byKey[st.stepKey] = st; });

  var patch = {
    currentSteps: waiting.map(function(sr) {
      var st = byKey[sr.stepKey] || {};
      return {
        stepKey: sr.stepKey,
        stepName: st.name || sr.stepKey,
        screen: (st.values && st.values.screen) || null,
        since: utcOfNaive(sr.recordCreatedDate)
      };
    })
  };
  var ended = CASE_STATUS[run.status];
  if (ended) {
    var cancelled = run.error && run.error.code === 'CANCELLED';
    patch.status = cancelled ? 'cancelled' : ended;
    patch.closedAt = iso(run.finishedAt) || new Date().toISOString();
    patch.currentSteps = [];
  }
  await db.model('WorkflowCase').unscopedQuery().findById(caseId).patch(patch);
  return patch;
}

/**
 * A date from one of the engine's older columns, which are `timestamp`
 * WITHOUT a time zone holding UTC wall-clock time: pg reads them as the
 * server's local time, so on a server east of UTC they come back hours early.
 * Read the wall clock as UTC. (workflow_cases' own dates are timestamptz.)
 */
function utcOfNaive(v) {
  if (!v) return null;
  if (!(v instanceof Date)) return iso(v);
  if (isNaN(v.getTime())) return null;
  return new Date(Date.UTC(v.getFullYear(), v.getMonth(), v.getDate(), v.getHours(), v.getMinutes(), v.getSeconds(), v.getMilliseconds())).toISOString();
}

function iso(v) {
  if (!v) return null;
  var d = v instanceof Date ? v : new Date(v);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

async function stepsOf(run) {
  try {
    return await versions.stepsForRun(run);
  } catch (e) {
    return [];
  }
}

/**
 * The case of a record: the open one if there is one, else the latest.
 * Tenant-scoped — another tenant's record has no case here.
 */
async function forSubject(input) {
  input = input || {};
  var subject = subjectOf(input, 'forSubject');
  var q = db.model('WorkflowCase').query().where({ subjectType: subject.subjectType, subjectId: subject.subjectId });
  if (input.flowKey) q = q.where({ flowKey: String(input.flowKey) });
  var rows = await q.orderBy('recordCreatedDate', 'desc');
  var open = rows.filter(function(r) { return r.status === 'open'; })[0];
  return caseView(open || rows[0] || null);
}

/** A case by id, tenant-scoped, or a 404. */
async function get(caseId) {
  var row = await db.model('WorkflowCase').query().findById(caseId);
  if (!row) throw fail(404, 'CASE_NOT_FOUND', 'No case "' + caseId + '".');
  return caseView(row);
}

/**
 * THE BOARD: cases of this tenant, newest first. Filters: `flowKey`,
 * `subjectType`, `status` (default open), `stepKey` (waiting on that step),
 * `subjectIds` (only these records — a list a page already has).
 */
async function list(filter) {
  filter = filter || {};
  var q = db.model('WorkflowCase').query();
  if (filter.flowKey) q = q.where({ flowKey: String(filter.flowKey) });
  if (filter.subjectType) q = q.where({ subjectType: String(filter.subjectType) });
  var status = filter.status === undefined ? 'open' : filter.status;
  if (status && status !== 'all') q = q.where({ status: String(status) });
  if (Array.isArray(filter.subjectIds)) q = q.whereIn('subjectId', filter.subjectIds.map(String));
  if (filter.stepKey) {
    q = q.whereRaw('"currentSteps" @> ?::jsonb', [JSON.stringify([{ stepKey: String(filter.stepKey) }])]);
  }
  var limit = Math.min(Math.max(parseInt(filter.limit, 10) || 500, 1), 2000);
  var rows = await q.orderBy('recordCreatedDate', 'desc').limit(limit);
  return rows.map(caseView);
}

module.exports = {
  start: start,
  runChanged: runChanged,
  forSubject: forSubject,
  get: get,
  list: list,
  caseView: caseView
};
