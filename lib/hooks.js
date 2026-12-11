// HOOKS — ANOTHER SYSTEM POSTS TO AN ADDRESS, AND A RUN STARTS.
//
// The address is /public/hooks/<hookId> (@xeplr/workflow-api serves it); it
// needs no sign-in, so the id is the only thing that names it — long and
// random, never guessed. What a hook id belongs to is found two ways, in
// this order:
//
//   1. a HOST'S SOURCE (registerHookSource): the app knows the id. One
//      workflow can then serve many addresses — the Slack notifier's single
//      workflow, started for whichever of its notifications was posted to,
//      each address the app's own record with its own secret and data:
//        fn(hookId) → null (not mine) | { workflowKey | workflowId,
//                     secret?, enabled?, data? }
//   2. a WORKFLOW'S OWN: a published workflow whose trigger is
//      { kind: 'hook', hookId, secret? } (the id is minted when the trigger
//      is first saved and kept after).
//
// The run gets what was posted as {trigger.body}, and a source's `data` as
// {trigger.data}. A secret, when there is one, comes in the X-Hook-Secret
// header and is compared in constant time.
//
// Refusals carry an HTTP status: 404 (no such address), 403 (turned off, or
// the secret does not match), 400 (not a JSON object), 409 (its workflow is
// not published, or the run could not start — the reason said).
//
// Answering does not wait for the run: receive() returns once the run is
// started, and the run goes on as any run does.

var crypto = require('crypto');
var db = require('./db');

var HOOK_ID = /^[A-Za-z0-9_-]{16,64}$/;
var sources = [];

function refuse(status, message, code) {
  var e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

/** A hook id nobody can guess: 24 URL-safe characters (144 bits). */
function newHookId() {
  return crypto.randomBytes(18).toString('base64url');
}

/** Lets the host say what a hook id is (see the top of this file). Returns a function that removes it. */
function registerHookSource(fn) {
  if (typeof fn !== 'function') throw new Error('registerHookSource: a function (hookId) → null | { workflowKey | workflowId, secret?, enabled?, data? }');
  sources.push(fn);
  return function() { sources = sources.filter(function(s) { return s !== fn; }); };
}

/** Equal, compared in constant time (both hashed first, so their lengths say nothing). */
function sameSecret(given, kept) {
  var a = crypto.createHash('sha256').update(String(given || '')).digest();
  var b = crypto.createHash('sha256').update(String(kept || '')).digest();
  return crypto.timingSafeEqual(a, b);
}

async function workflowFor(found) {
  var Workflow = db.model('Workflow');
  var q = Workflow.unscopedQuery().where({ isActive: true });
  if (found.workflowId) q.where({ id: String(found.workflowId) });
  else q.where({ key: String(found.workflowKey) });
  return q.first();
}

async function findHook(hookId) {
  for (var i = 0; i < sources.length; i++) {
    var found = await sources[i](hookId);
    if (!found) continue;
    if (!found.workflowId && !found.workflowKey) throw new Error('A hook source answered without workflowKey or workflowId');
    var w = await workflowFor(found);
    if (!w) throw refuse(409, 'The workflow this address starts is gone', 'HOOK_NO_WORKFLOW');
    return { workflow: w, secret: found.secret || null, enabled: found.enabled !== false, data: found.data === undefined ? null : found.data };
  }
  var own = await db.model('Workflow').unscopedQuery()
    .where({ isActive: true })
    .whereRaw("\"trigger\"->>'kind' = 'hook' and \"trigger\"->>'hookId' = ?", [hookId])
    .first();
  if (!own) return null;
  return { workflow: own, secret: own.trigger.secret || null, enabled: own.trigger.enabled !== false, data: null };
}

/**
 * A call to a hook's address. → { runId, workflowId }
 * @param hookId   from the address
 * @param body     the parsed JSON posted
 * @param headers  the request's headers (lower-case names); only x-hook-secret is read
 */
async function receive(hookId, body, headers) {
  var id = String(hookId || '');
  if (!HOOK_ID.test(id)) throw refuse(404, 'Nothing is at this address', 'HOOK_NOT_FOUND');
  var hook = await findHook(id);
  if (!hook) throw refuse(404, 'Nothing is at this address', 'HOOK_NOT_FOUND');
  if (!hook.enabled) throw refuse(403, 'This address is turned off', 'HOOK_OFF');
  if (hook.secret && !sameSecret((headers || {})['x-hook-secret'], hook.secret)) throw refuse(403, 'The X-Hook-Secret header does not match', 'HOOK_SECRET');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw refuse(400, 'Send a JSON object', 'HOOK_BODY');
  if (hook.workflow.status !== 'published') throw refuse(409, 'The workflow this address starts is not published', 'HOOK_NOT_PUBLISHED');

  var triggerData = { kind: 'hook', hookId: id, body: body, receivedAt: new Date().toISOString() };
  if (hook.data !== null) triggerData.data = hook.data;
  // fire() reads the workflow's own trigger for its params; a host's single
  // workflow may carry any trigger, so a missing one is read as a hook.
  var w = hook.workflow.trigger ? hook.workflow : Object.assign({}, hook.workflow, { trigger: { kind: 'hook' } });
  var r = await require('./triggers').fire(w, triggerData);
  if (!r.fired) throw refuse(409, r.reason || 'The run could not start', 'HOOK_NOT_STARTED');
  return { runId: r.runId, workflowId: hook.workflow.id };
}

/**
 * START AGAIN what a hook started: the same body, posted again — a NEW run,
 * and the one it repeats stays as it was. The address is looked up afresh, so
 * the run gets what the host's source says NOW (a notification's lines as
 * they are today) and an address since switched off refuses. No secret is
 * asked: the caller is signed in and the body is one a sender already sent.
 * → { runId, workflowId, again: runId }
 */
async function runAgain(runId) {
  var run = await db.model('WorkflowRun').query().findById(String(runId));
  if (!run) throw refuse(404, 'No such run', 'RUN_NOT_FOUND');
  var t = run.triggerData || {};
  if (t.kind !== 'hook' || !t.hookId || !t.body) throw refuse(409, 'Only a run a call to an address started can be sent again', 'NOT_A_HOOK_RUN');
  var hook = await findHook(String(t.hookId));
  if (!hook) throw refuse(409, 'Its address is gone', 'HOOK_NOT_FOUND');
  if (!hook.enabled) throw refuse(409, 'Its address is turned off', 'HOOK_OFF');
  if (hook.workflow.status !== 'published') throw refuse(409, 'The workflow this address starts is not published', 'HOOK_NOT_PUBLISHED');
  var triggerData = { kind: 'hook', hookId: t.hookId, body: t.body, receivedAt: new Date().toISOString(), again: run.id };
  if (hook.data !== null) triggerData.data = hook.data;
  var w = hook.workflow.trigger ? hook.workflow : Object.assign({}, hook.workflow, { trigger: { kind: 'hook' } });
  var r = await require('./triggers').fire(w, triggerData);
  if (!r.fired) throw refuse(409, r.reason || 'The run could not start', 'HOOK_NOT_STARTED');
  return { runId: r.runId, workflowId: hook.workflow.id, again: run.id };
}

module.exports = { receive: receive, runAgain: runAgain, registerHookSource: registerHookSource, newHookId: newHookId, HOOK_ID: HOOK_ID, _sources: function() { return sources; } };
