// A WORKFLOW THE HOST SHIPS — one nobody designs, kept as the host's code
// says it is.
//
// An app whose work is ONE fixed workflow (the Slack notifier: a call came
// → its lines → slack-send) has no designer to make it in. It describes the
// workflow in code and calls keepWorkflow() at every start: the workflow is
// made, published, and brought back to the description whenever it differs —
// so an upgrade of the app is an upgrade of its workflow, and an edit made
// some other way does not survive a restart. Runs already going are safe:
// each run reads the steps it started with (lib/versions.js).
//
//   keepWorkflow({ key, name, description?, trigger?, params?, steps: [
//     { stepKey, actionName, values?, name?, transitions?, onError?, timeoutMs?, kind? }
//   ] }, { mt?, everyTenant? })   → { workflow, changed }
//
// `key` is how the host finds it again (and how a hook source names it). It
// is written for the tenant `mt` ({ mtId1, … }), or for none — or, with
// `everyTenant: true`, as THE DEFAULT every tenant runs ('*' in its tenant
// columns, lib/scopes.js): an app many companies sign up to ships its
// approvals once, and each company's cases (lib/cases.js) find it.

var { generateId } = require('@xeplr/utils/lib/helpers');
var { runWithMt } = require('@xeplr/db');
var db = require('./db');
var scopes = require('./scopes');

var STEP_FIELDS = ['stepKey', 'name', 'kind', 'actionName', 'values', 'transitions', 'onError', 'timeoutMs'];

// Steps that park the run until someone answers: a step running one of these
// is a `wait` step unless the description says otherwise.
var WAITING_ACTIONS = ['approval', 'wait', 'screen-show'];

function stepOf(s, i) {
  if (!s || !s.stepKey || !s.actionName) throw new Error('keepWorkflow: step ' + (i + 1) + ' needs stepKey and actionName');
  var kind = s.kind || (WAITING_ACTIONS.indexOf(String(s.actionName)) > -1 ? 'wait' : 'auto');
  if (kind !== 'auto' && kind !== 'wait') throw new Error('keepWorkflow: step "' + s.stepKey + '" kind is auto or wait');
  return {
    stepKey: String(s.stepKey), name: s.name || null, kind: kind, actionName: String(s.actionName),
    values: s.values || null, transitions: s.transitions || null,
    onError: s.onError || 'stop', timeoutMs: s.timeoutMs || null
  };
}

// Postgres jsonb keeps an object's keys in its own order, so two equal
// descriptions are compared with their keys sorted. Inside a value (an
// arrow, a step's values) a key set to null is the same as one left out: the
// step model writes `condition: null` on every arrow it saves.
function canonical(v, inside) {
  if (Array.isArray(v)) return v.map(function(x) { return canonical(x, true); });
  if (v && typeof v === 'object') {
    var out = {};
    Object.keys(v).sort().forEach(function(k) {
      if (v[k] === undefined || (inside && v[k] === null)) return;
      out[k] = canonical(v[k], true);
    });
    return out;
  }
  return v;
}

function same(a, b) {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

async function keepWorkflow(def, opts) {
  if (!def || !def.key || !def.name) throw new Error('keepWorkflow: { key, name, steps } — key is how the host finds it again');
  if (!Array.isArray(def.steps) || !def.steps.length) throw new Error('keepWorkflow: "' + def.key + '" has no steps');
  var steps = def.steps.map(stepOf);
  var mt = (opts && opts.mt) || {};
  var every = Boolean(opts && opts.everyTenant);
  return runWithMt(every ? {} : mt, async function() {
    var Workflow = db.model('Workflow');
    var StepModel = db.model('WorkflowStep');
    // Every tenant's: written and read with '*' in the tenant columns, which a
    // scoped query would refuse — so unscoped, and only the default row.
    var tenant = every ? scopes.columnsFor(0) : {};
    var W = every ? { query: function(trx) { return Workflow.unscopedQuery(trx); }, transaction: Workflow.transaction.bind(Workflow) } : Workflow;
    var Step = every ? { query: function(trx) { return StepModel.unscopedQuery(trx); } } : StepModel;
    var wanted = {
      name: String(def.name), description: def.description || null,
      trigger: def.trigger === undefined ? null : def.trigger, params: def.params || null
    };
    var found = Workflow.unscopedQuery().where({ key: String(def.key), isActive: true });
    if (every) Object.keys(tenant).forEach(function(c) { found = found.where(c, tenant[c]); });
    var w = await found.first();
    if (w) {
      var have = (await Step.query().where({ workflowId: w.id }).orderBy('position')).map(function(s) {
        var o = {};
        STEP_FIELDS.forEach(function(k) { o[k] = s[k] === undefined ? null : s[k]; });
        return o;
      });
      // A saved trigger keeps what was minted for it (a hook's id).
      var trigger = wanted.trigger && w.trigger && w.trigger.kind === wanted.trigger.kind ? Object.assign({}, w.trigger, wanted.trigger) : wanted.trigger;
      var unchanged = w.status === 'published' && w.name === wanted.name && (w.description || null) === wanted.description &&
        same(w.trigger || null, trigger) && same(w.params || null, wanted.params) && same(have, steps);
      if (unchanged) return { workflow: w, changed: false };
      await W.transaction(async function(trx) {
        await W.query(trx).patchAndFetchById(w.id, { name: wanted.name, description: wanted.description, trigger: trigger, params: wanted.params, status: 'published', kind: 'workflow' });
        await Step.query(trx).delete().where({ workflowId: w.id });
        for (var i = 0; i < steps.length; i++) {
          await Step.query(trx).insert(Object.assign({ id: generateId(), workflowId: w.id, position: i }, steps[i], tenant));
        }
      });
      return { workflow: await Workflow.unscopedQuery().findById(w.id), changed: true };
    }
    var id = generateId();
    await W.transaction(async function(trx) {
      await W.query(trx).insert(Object.assign({ id: id, key: String(def.key), kind: 'workflow', status: 'published' }, wanted, tenant));
      for (var i = 0; i < steps.length; i++) {
        await Step.query(trx).insert(Object.assign({ id: generateId(), workflowId: id, position: i }, steps[i], tenant));
      }
    });
    return { workflow: await Workflow.unscopedQuery().findById(id), changed: true };
  });
}

module.exports = { keepWorkflow: keepWorkflow };
