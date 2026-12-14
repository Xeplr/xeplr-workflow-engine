// NOTICES — every message the engine wants sent, as a row, so none is missed.
//
// A task assigned, a reminder, an escalation, a step overdue, a step nobody
// can be found for: each becomes a notice WHEN IT HAPPENS (queue), and the
// sweep — the pass the jobs clock already runs every minute — hands it to the
// host to deliver (deliver). The engine knows a role's name, not its members'
// addresses; the host turns `to` into people and sends the email or the push.
//
// WHY ROWS AND NOT A CALL. `onTask` is told and forgotten: if the mail server
// is down at that second, the reminder is marked sent and nobody hears of it.
// Here a notice is marked sent only once the host's delivery returned:
//
//   the host throws            retried at 5 min, 15 min, 1 h, 3 h, 6 h, 12 h,
//                              24 h — then `failed`, and an `undelivered`
//                              notice tells whoever the host says (an admin)
//   the host cannot send at    `held` (err.held): retried every 15 minutes,
//   all (mail not set up)      attempts not counted, so they go out once it is
//   nobody to send to          `nobody` (the host returns { nobody: true }), and
//                              a `nobody` notice says which step and rule
//   the task is answered       what it no longer needs — its reminders, its
//   before it went out         escalations — is `dropped`: no nagging about
//                              work that is done
//
// ONCE. `dedupeKey` is unique: the same thing happening twice (two processes,
// a retried sweep) is one notice. A notice is CLAIMED by moving its
// nextAttemptAt with a conditional update, so two processes deliver it once.

var { generateId } = require('@xeplr/utils/lib/helpers');
var db = require('./db');

var deliverFn = null;
var BACKOFF_MIN = [5, 15, 60, 180, 360, 720, 1440];
var HELD_MIN = 15;
var LEASE_MIN = 10;
// What a task answered no longer needs. 'assigned' stays: it says who did it.
var DROPPABLE = ['reminder', 'escalated', 'overdue'];

function setDeliver(fn) { deliverFn = typeof fn === 'function' ? fn : null; }
function isOn() { return Boolean(deliverFn); }

function inMinutes(n, from) { return new Date((from || Date.now()) + n * 60000).toISOString(); }

function isDuplicate(err) {
  return err && (err.code === '23505' || /duplicate key|unique/i.test(String(err.message || '')));
}

function mtOf(row) {
  row = row || {};
  return { mtId1: row.mtId1 || null, mtId2: row.mtId2 || null, mtId3: row.mtId3 || null, mtId4: row.mtId4 || null };
}

/** Who a task is for, as a notice says it. */
function recipientOf(task) {
  if (!task) return null;
  if (task.assigneeUserId) return { userId: task.assigneeUserId, email: task.assigneeEmail || null, name: task.assigneeName || null };
  if (task.assigneeEmail) return { email: task.assigneeEmail, name: task.assigneeName || null };
  if (task.assigneeRole) return { role: task.assigneeRole };
  return { anyone: true };
}

/**
 * Write one notice. `n`: { event, task?, runId?, caseId?, stepKey?, to?, cc?,
 * info?, key, once?, mt? }. `key` makes it unique with the task and event; the same
 * key twice is one notice (null back). Off — no host delivers — it writes
 * nothing, so an engine without a host is unchanged.
 */
async function queue(n, trx) {
  if (!deliverFn || !n || !n.event) return null;
  var task = n.task || null;
  var row = Object.assign({
    id: generateId(),
    event: n.event,
    taskId: task ? task.id : (n.taskId || null),
    runId: n.runId || (task && task.runId) || null,
    caseId: n.caseId || (task && task.caseId) || null,
    stepKey: n.stepKey || (task && task.stepKey) || null,
    to: n.to || (task ? [recipientOf(task)] : null),
    cc: n.cc && n.cc.length ? n.cc : null,
    info: Object.assign({ title: task ? task.title : null, dueAt: task ? task.dueAt || null : null }, n.info || {}),
    // `once`: what the notice is unique to when that is not the task — a
    // step's escalation, shared by everyone the step is for.
    dedupeKey: [n.event, n.once || (task && task.id) || n.taskId || n.runId || '-', n.key || '0'].join(':').slice(0, 160),
    status: 'pending',
    attempts: 0,
    nextAttemptAt: new Date().toISOString()
  }, mtOf(n.mt || task));
  try {
    return await db.model('WorkflowNotice').unscopedQuery(trx).insert(row);
  } catch (err) {
    if (isDuplicate(err)) return null;
    throw err;
  }
}

/**
 * The task is no longer waiting (answered, withdrawn, cancelled): what it
 * still had to send about being late is dropped.
 */
async function dropForTasks(taskIds, trx) {
  taskIds = (taskIds || []).filter(Boolean);
  if (!taskIds.length) return 0;
  return db.model('WorkflowNotice').unscopedQuery(trx).whereIn('taskId', taskIds)
    .whereIn('status', ['pending', 'held']).whereIn('event', DROPPABLE)
    .patch({ status: 'dropped', nextAttemptAt: null });
}

/** Is this notice still worth sending — its task still waiting? */
async function stillWanted(notice) {
  if (!notice.taskId || DROPPABLE.indexOf(notice.event) === -1) return true;
  var task = await db.model('WorkflowTask').unscopedQuery().findById(notice.taskId).select('status');
  return Boolean(task && ['open', 'claimed', 'queued'].indexOf(task.status) > -1);
}

/**
 * Deliver what is due. Across tenants. Each notice claimed once; the host's
 * answer decides its fate (see the top of this file). Returns what happened.
 */
async function sweep(at) {
  if (!deliverFn) return [];
  var stamp = (at instanceof Date ? at : new Date()).toISOString();
  var Notice = db.model('WorkflowNotice');
  var due = await Notice.unscopedQuery().whereIn('status', ['pending', 'held'])
    .whereNotNull('nextAttemptAt').where('nextAttemptAt', '<=', stamp)
    .orderBy('nextAttemptAt', 'asc').limit(100);
  var out = [];
  for (var i = 0; i < due.length; i++) {
    var n = due[i];
    // Claimed by moving its time on: only the process whose update landed sends.
    var claimed = await Notice.unscopedQuery().findById(n.id).whereIn('status', ['pending', 'held'])
      .where('nextAttemptAt', n.nextAttemptAt)
      .patch({ nextAttemptAt: inMinutes(LEASE_MIN), attempts: n.attempts + 1 });
    if (!claimed) continue;

    if (!(await stillWanted(n))) {
      await Notice.unscopedQuery().findById(n.id).patch({ status: 'dropped', nextAttemptAt: null, attempts: n.attempts });
      out.push({ id: n.id, status: 'dropped' });
      continue;
    }

    var result, error = null;
    try {
      result = await deliverFn(view(n));
    } catch (err) {
      error = err || new Error('delivery failed');
    }

    if (!error && result && result.nobody) {
      await Notice.unscopedQuery().findById(n.id).patch({
        status: 'nobody', nextAttemptAt: null, lastError: result.reason ? String(result.reason).slice(0, 2000) : null
      });
      // Said out loud, once — unless this was itself the alarm, which would
      // only ring itself again.
      if (n.event !== 'nobody' && n.event !== 'undelivered') {
        await queue({ event: 'nobody', taskId: n.taskId, runId: n.runId, caseId: n.caseId, stepKey: n.stepKey,
          to: [{ role: 'admin' }], info: Object.assign({}, n.info || {}, { forEvent: n.event, wanted: n.to, reason: result.reason || null }),
          key: n.id, mt: n });
      }
      out.push({ id: n.id, status: 'nobody' });
      continue;
    }

    if (!error) {
      await Notice.unscopedQuery().findById(n.id).patch({
        status: 'sent', sentAt: new Date().toISOString(), nextAttemptAt: null, lastError: null,
        sentTo: result && Array.isArray(result.sentTo) ? result.sentTo : null
      });
      out.push({ id: n.id, status: 'sent' });
      continue;
    }

    var message = String(error.message || error).slice(0, 2000);
    if (error.held) {
      // Cannot send at all yet: wait, without using up its tries.
      await Notice.unscopedQuery().findById(n.id).patch({ status: 'held', attempts: n.attempts, nextAttemptAt: inMinutes(HELD_MIN), lastError: message });
      out.push({ id: n.id, status: 'held' });
      continue;
    }
    var tries = n.attempts + 1;
    if (tries >= BACKOFF_MIN.length + 1) {
      await Notice.unscopedQuery().findById(n.id).patch({ status: 'failed', nextAttemptAt: null, lastError: message });
      if (n.event !== 'undelivered') {
        await queue({ event: 'undelivered', taskId: n.taskId, runId: n.runId, caseId: n.caseId, stepKey: n.stepKey,
          to: [{ role: 'admin' }], info: Object.assign({}, n.info || {}, { forEvent: n.event, wanted: n.to, error: message, tries: tries }),
          key: n.id, mt: n });
      }
      out.push({ id: n.id, status: 'failed' });
      continue;
    }
    await Notice.unscopedQuery().findById(n.id).patch({ status: 'pending', nextAttemptAt: inMinutes(BACKOFF_MIN[tries - 1]), lastError: message });
    out.push({ id: n.id, status: 'retry', tries: tries });
  }
  return out;
}

/** A notice as the host and a list see it. */
function view(n) {
  return {
    id: n.id, event: n.event, taskId: n.taskId || null, runId: n.runId || null, caseId: n.caseId || null,
    stepKey: n.stepKey || null, to: n.to || [], cc: n.cc || [], info: n.info || {},
    status: n.status, attempts: n.attempts, lastError: n.lastError || null,
    sentAt: n.sentAt || null, sentTo: n.sentTo || null, createdAt: n.recordCreatedDate || null,
    mt: mtOf(n)
  };
}

/** Notices for a list (the tenant's own): by status, case or task; newest first. */
async function list(filter) {
  filter = filter || {};
  var q = db.model('WorkflowNotice').query();
  if (filter.status) q.whereIn('status', String(filter.status).split(',').map(function(s) { return s.trim(); }).filter(Boolean));
  if (filter.caseId) q.where({ caseId: filter.caseId });
  if (filter.taskId) q.where({ taskId: filter.taskId });
  if (filter.event) q.where({ event: filter.event });
  var limit = Math.min(Math.max(parseInt(filter.limit, 10) || 100, 1), 500);
  var rows = await q.orderBy('recordCreatedDate', 'desc').limit(limit);
  return rows.map(view);
}

/** Send a failed, held or nobody notice again now (an admin fixed the cause). */
async function retry(id) {
  var n = await db.model('WorkflowNotice').query().findById(id);
  if (!n) { var e = new Error('No notice "' + id + '".'); e.status = 404; e.code = 'NOTICE_NOT_FOUND'; throw e; }
  if (['failed', 'held', 'nobody', 'pending'].indexOf(n.status) === -1) {
    var c = new Error('This notice was ' + n.status + '; there is nothing to send again.'); c.status = 409; c.code = 'NOTICE_DONE'; throw c;
  }
  await db.model('WorkflowNotice').query().findById(id).patch({ status: 'pending', attempts: 0, nextAttemptAt: new Date().toISOString() });
  return view(await db.model('WorkflowNotice').query().findById(id));
}

module.exports = {
  setDeliver: setDeliver, isOn: isOn, queue: queue, dropForTasks: dropForTasks, sweep: sweep,
  list: list, retry: retry, view: view, recipientOf: recipientOf, BACKOFF_MIN: BACKOFF_MIN
};
