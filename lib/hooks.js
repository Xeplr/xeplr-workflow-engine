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
// The run gets what was posted as {trigger.body}, a source's `data` as
// {trigger.data}, and the ids the ADDRESS carried as {trigger.mt}:
// mtId1–mtId4, from the path (/public/hooks/<hookId>/<mtId1>/<mtId2>…) or the
// query (?mtId1=acme&mtId2=store-7) — one app serving many apps, companies or
// channels says which in the address. They are values for the run to use, not
// tenancy: the run is not scoped by them. Whoever holds the address's key and
// secret may send any; each is checked (MT_VALUE) and kept only when given.
//
// WHO MAY CALL — compared in constant time, either way:
//
//   an API KEY + SECRET (a source's `apiKey`, with `secret` or only its
//   `secretHash`): the caller sends both, X-Api-Key and X-Api-Secret. An
//   address then works like an API with its own credentials — each entry of
//   the host's its own pair. A host that keeps only `hashSecret(secret)`
//   never holds the secret itself: it is shown once and can only be made anew
//   (`newApiKey()`, `newApiSecret()`).
//   a SECRET alone (`secret` or `secretHash`, no apiKey): X-Hook-Secret.
//
// Refusals carry an HTTP status: 404 (no such address), 401 (a key or secret
// missing or wrong — which one is not said), 403 (turned off, or the
// X-Hook-Secret does not match), 400 (not a JSON object), 409 (its workflow is
// not published, or the run could not start — the reason said).
//
// Answering does not wait for the run: receive() returns once the run is
// started, and the run goes on as any run does.

var crypto = require('crypto');
var db = require('./db');

var HOOK_ID = /^[A-Za-z0-9_-]{16,64}$/;
var MT_KEYS = ['mtId1', 'mtId2', 'mtId3', 'mtId4'];
var MT_VALUE = /^[A-Za-z0-9_.:@-]{1,100}$/;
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

/** An API key for an address: 'hk_' + 24 URL-safe characters. Not a secret — it says who calls. */
function newApiKey() {
  return 'hk_' + crypto.randomBytes(18).toString('base64url');
}

/** An API secret: 43 URL-safe characters (256 bits). Show it once; keep hashSecret(it). */
function newApiSecret() {
  return crypto.randomBytes(32).toString('base64url');
}

/** What a host keeps instead of a secret: its SHA-256, hex. */
function hashSecret(secret) {
  return crypto.createHash('sha256').update(String(secret || '')).digest('hex');
}

/** Lets the host say what a hook id is (see the top of this file). Returns a function that removes it. */
function registerHookSource(fn) {
  if (typeof fn !== 'function') throw new Error('registerHookSource: a function (hookId) → null | { workflowKey | workflowId, apiKey?, secret? | secretHash?, enabled?, data? }');
  sources.push(fn);
  return function() { sources = sources.filter(function(s) { return s !== fn; }); };
}

/** Equal, compared in constant time (both hashed first, so their lengths say nothing). */
function sameSecret(given, kept) {
  var a = crypto.createHash('sha256').update(String(given || '')).digest();
  var b = crypto.createHash('sha256').update(String(kept || '')).digest();
  return crypto.timingSafeEqual(a, b);
}

/** A secret given against a hook's secret, or its hash (hex), in constant time. */
function secretMatches(given, hook) {
  if (hook.secretHash) {
    var a = Buffer.from(hashSecret(given), 'hex');
    var b = Buffer.from(String(hook.secretHash).toLowerCase(), 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  return sameSecret(given, hook.secret);
}

/** Whether the call carries what the hook asks for: refuses otherwise. */
function checkCaller(hook, headers) {
  var h = headers || {};
  if (hook.apiKey) {
    // Both compared, whatever the first said: the time taken says nothing.
    var keyOk = sameSecret(h['x-api-key'], hook.apiKey);
    var secretOk = Boolean(hook.secret || hook.secretHash) && secretMatches(h['x-api-secret'], hook);
    if (!keyOk || !secretOk) throw refuse(401, 'Send this address\'s API key and secret, in the X-Api-Key and X-Api-Secret headers', 'HOOK_UNAUTHORIZED');
    return;
  }
  if ((hook.secret || hook.secretHash) && !secretMatches(h['x-hook-secret'], hook)) throw refuse(403, 'The X-Hook-Secret header does not match', 'HOOK_SECRET');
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
    if (found.apiKey && !found.secret && !found.secretHash) throw new Error('A hook source answered an apiKey with no secret or secretHash');
    return { workflow: w, apiKey: found.apiKey || null, secret: found.secret || null, secretHash: found.secretHash || null, enabled: found.enabled !== false, data: found.data === undefined ? null : found.data };
  }
  var own = await db.model('Workflow').unscopedQuery()
    .where({ isActive: true })
    .whereRaw("\"trigger\"->>'kind' = 'hook' and \"trigger\"->>'hookId' = ?", [hookId])
    .first();
  if (!own) return null;
  return { workflow: own, secret: own.trigger.secret || null, enabled: own.trigger.enabled !== false, data: null };
}

/**
 * The ids an address carried, checked: { mtId1?, … } — only those given, each
 * letters, digits and _ . : @ - (at most 100). null when none. Refuses (400)
 * anything else, a key that is not mtId1–mtId4 included, naming it.
 */
function addressIds(mt) {
  if (mt === undefined || mt === null) return null;
  if (typeof mt !== 'object' || Array.isArray(mt)) throw refuse(400, 'The address\'s ids are mtId1 to mtId4', 'HOOK_MT');
  var out = {};
  Object.keys(mt).forEach(function(k) {
    var v = mt[k];
    if (v === undefined || v === null || v === '') return;
    if (MT_KEYS.indexOf(k) === -1) throw refuse(400, '"' + k + '" is not one of the address\'s ids: mtId1 to mtId4', 'HOOK_MT');
    if (typeof v !== 'string' || !MT_VALUE.test(v)) throw refuse(400, k + ' may hold letters, digits and _ . : @ - (at most 100)', 'HOOK_MT');
    out[k] = v;
  });
  return Object.keys(out).length ? out : null;
}

/**
 * A call to a hook's address. → { runId, workflowId }
 * @param hookId   from the address
 * @param body     the parsed JSON posted
 * @param headers  the request's headers (lower-case names); only x-api-key, x-api-secret and x-hook-secret are read
 * @param mt       the ids the address carried, { mtId1?, …, mtId4? } (the route reads its path and query) → {trigger.mt}
 */
async function receive(hookId, body, headers, mt) {
  var id = String(hookId || '');
  if (!HOOK_ID.test(id)) throw refuse(404, 'Nothing is at this address', 'HOOK_NOT_FOUND');
  var hook = await findHook(id);
  if (!hook) throw refuse(404, 'Nothing is at this address', 'HOOK_NOT_FOUND');
  if (!hook.enabled) throw refuse(403, 'This address is turned off', 'HOOK_OFF');
  checkCaller(hook, headers);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw refuse(400, 'Send a JSON object', 'HOOK_BODY');
  var ids = addressIds(mt);
  if (hook.workflow.status !== 'published') throw refuse(409, 'The workflow this address starts is not published', 'HOOK_NOT_PUBLISHED');

  var triggerData = { kind: 'hook', hookId: id, body: body, receivedAt: new Date().toISOString() };
  if (ids) triggerData.mt = ids;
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
  // The same address's ids: sent again is the same call.
  if (t.mt) triggerData.mt = t.mt;
  if (hook.data !== null) triggerData.data = hook.data;
  var w = hook.workflow.trigger ? hook.workflow : Object.assign({}, hook.workflow, { trigger: { kind: 'hook' } });
  var r = await require('./triggers').fire(w, triggerData);
  if (!r.fired) throw refuse(409, r.reason || 'The run could not start', 'HOOK_NOT_STARTED');
  return { runId: r.runId, workflowId: hook.workflow.id, again: run.id };
}

module.exports = { receive: receive, runAgain: runAgain, addressIds: addressIds, MT_KEYS: MT_KEYS, registerHookSource: registerHookSource, newHookId: newHookId, newApiKey: newApiKey, newApiSecret: newApiSecret, hashSecret: hashSecret, HOOK_ID: HOOK_ID, _sources: function() { return sources; } };
