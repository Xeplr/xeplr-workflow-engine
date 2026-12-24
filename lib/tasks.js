// TASKS — the waits a person answers, and everything people do with them.
//
// A screen (screen-show) or an approval that parks opens tasks (afterPark).
// People see them in an inbox (listMine), may take one so nobody else works on
// it (claim / release), and answer it (answer). An approval goes on once its
// rule is met; a screen goes on with what was submitted. Both through the one
// resumeByKey every answer goes through, with the person recorded.
//
// WHO MAY ACT is decided here, from the user the host's request carries
// ({ id, roles }): a task for a user is theirs, a task for a role is anyone's
// holding it, a task for neither is anyone's in the company — and a Super
// Admin may act on any (the same rule as flows.mayAnswer). A claimed task is
// the claimer's alone. The engine never reads the auth tables.
//
// The host is told when a task opens, falls due or is escalated (onTask), so
// it can send the email or the push notification — the engine knows a role's
// name, not its members' addresses.

var { generateId } = require('@xeplr/utils/lib/helpers');
var db = require('./db');
var approval = require('./actions/approval');

var notices = require('./notices');

var LIVE = ['queued', 'open', 'claimed'];
var hook = null;
var resolver = null;

function setTaskHook(fn) { hook = typeof fn === 'function' ? fn : null; }

/**
 * How the host turns a step's rule into people: async (rule, ctx) → [{ userId,
 * email, name }]. `rule` is the step's `assign` ({ who: [{ kind, value, scope }],
 * mode }); `ctx` { case, runId, stepKey, mt }. The engine never reads the
 * sign-in tables — "the Controller at this plant" is the host's to answer.
 */
function setAssigneeResolver(fn) { resolver = typeof fn === 'function' ? fn : null; }

// What a notice is called for each thing tell() says.
var NOTICE_OF = { created: 'assigned', reminder: 'reminder', escalated: 'escalated', due: 'overdue', reassigned: 'assigned' };

// `info` says what happened, in the words a message needs: a reminder's
// channels and how long the task has waited; an escalation's from, to and
// whether the first person keeps it.
function tell(event, task, info) {
  // THE NOTICE FIRST, AND AWAITED BY NOBODY BUT ITSELF: written as a row, it
  // is delivered — and retried — by the sweep (lib/notices.js). onTask stays
  // for hosts that only want to hear of it.
  var kind = NOTICE_OF[event];
  if (kind && notices.isOn() && task) {
    info = info || {};
    var extra = Object.assign({}, info);
    delete extra.noticeTo; delete extra.noticeCc; delete extra.key; delete extra.noticeOnce;
    notices.queue({ event: kind, task: task, to: info.noticeTo || null, cc: info.noticeCc || null, info: extra, key: info.key || '0', once: info.noticeOnce || null }).catch(function(err) {
      console.error('[workflow] could not queue the ' + kind + ' notice for task ' + task.id + ':', err.message);
    });
  }
  if (!hook) return;
  // The host's hook hears what it always did: the notice's own fields stay with the notice.
  var told = Object.assign({}, info || {});
  delete told.noticeTo; delete told.noticeCc; delete told.key; delete told.noticeOnce;
  Promise.resolve().then(function() { return hook(event, task, told); }).catch(function(err) {
    console.error('[workflow] onTask(' + event + ') failed:', err.message);
  });
}

function fail(status, code, message) {
  var err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function mayAnswer(role, user) { return require('./flows').mayAnswer(role, user); }

function now() { return new Date().toISOString(); }

function noted(task, entry) {
  return (task.history || []).concat([Object.assign({ at: now() }, entry)]);
}

/** May this user act on this task at all (before claims)? */
function isFor(task, user) {
  if (!user || !user.id) return false;
  var roles = Array.isArray(user.roles) ? user.roles : [];
  if (roles.indexOf('Super Admin') > -1) return true;
  if (isAlsoFor(task, user)) return true;
  if (task.assigneeUserId) return task.assigneeUserId === user.id;
  if (task.assigneeEmail) return emailOf(user) === task.assigneeEmail;
  return mayAnswer(task.assigneeRole, user);
}

/** Given the task too by an escalation that kept it with the first person. */
function isAlsoFor(task, user) {
  var roles = Array.isArray(user.roles) ? user.roles : [];
  return (task.alsoFor || []).some(function(a) {
    if (!a) return false;
    if (a.userId) return a.userId === user.id;
    if (a.email) return emailOf(user) === String(a.email).toLowerCase();
    if (a.role) return roles.indexOf(a.role) > -1;
    return false;
  });
}

/** The signed-in user's email as tasks store it (lower case), or ''. */
function emailOf(user) {
  return user && user.email ? String(user.email).trim().toLowerCase() : '';
}

/** Who a task is for, in words: a role, an email, or anyone. */
function forWhom(task) {
  return task.assigneeRole || task.assigneeEmail || (task.assigneeUserId ? 'user:' + task.assigneeUserId : 'anyone');
}

// ── opening ───────────────────────────────────────────────────────────────

/**
 * A step that a person answers has just parked: open its tasks. Called by the
 * runner with the step's resolved input. Anything else that waits — an email
 * link, a job — opens none.
 */
async function afterPark(run, path, step, stepRun, resumeKeyId, input, came) {
  input = input || {};
  // SENT HERE WITH A NOTE — "Sent back by Kavya: the 5M points are thin" —
  // the people of this step hear it in the message that gives it to them.
  var told = { case: caseOf(run) };
  var before = came && came.cameWith;
  if (before && before.note) {
    told.note = before.note;
    told.from = before.noteBy || null;
    told.action = before.action || null;
    told.fromStep = came.fromStepKey || null;
  }
  var about = caseOf(run);
  var base = {
    runId: run.id, workflowId: run.workflowId, pathId: path ? path.id : null, stepRunId: stepRun.id,
    resumeKeyId: resumeKeyId, stepKey: step.stepKey, title: input.title || step.name || step.stepKey,
    caseId: about.id || null,
    // Listed first, marked in the host's Tasks panel (approval's `urgent`).
    urgent: input.urgent === true || input.urgent === 'true',
    // The designed email each approver is sent (approval's `email`), by name.
    emailTemplate: typeof input.email === 'string' && input.email.trim() ? input.email.trim() : null
  };
  var rows = [];
  var nobody = null;
  if (step.actionName === 'screen-show' && input.assign && resolver) {
    // PEOPLE FROM A RULE: the host says who "the owner", "the Controller at
    // this plant", "the D1 team" are, now, for this case. One task each;
    // `mode` says whether one of them, all of them, or each in turn.
    var rule = assignOf(input.assign);
    var people = await resolvePeople(rule, { case: about, runId: run.id, stepKey: step.stepKey, mt: mtOfRow(run) });
    var inTurnS = rule.mode === 'inTurn';
    var dueS = dueFrom(input.leadTime, Date.now());
    people.forEach(function(person, i) {
      rows.push(Object.assign({}, base, {
        kind: 'screen', position: i, status: inTurnS && i > 0 ? 'queued' : 'open',
        assigneeUserId: person.userId || null, assigneeEmail: person.userId ? (person.email || null) : (person.email || null),
        assigneeName: person.name || null, assigneeRole: null,
        dueAt: inTurnS && i > 0 ? null : dueS
      }));
    });
    if (!people.length) {
      // NOBODY FITS THE RULE — never silent. The task still opens, for the
      // rule's role (so whoever is given it later sees it), and a notice says
      // which step found nobody.
      var firstRole = (rule.who.filter(function(w) { return w.kind === 'role'; })[0] || {}).value || null;
      rows.push(Object.assign({}, base, { kind: 'screen', position: 0, status: 'open', assigneeRole: firstRole, dueAt: dueS }));
      nobody = rule;
    }
  } else if (step.actionName === 'screen-show') {
    rows.push(Object.assign({}, base, { kind: 'screen', position: 0, status: 'open', assigneeRole: input.assignTo || null,
      dueAt: dueFrom(input.leadTime, Date.now()) }));
  } else if (step.actionName === 'approval') {
    var approvers = approval.approversOf(input.approvers);
    var inTurn = input.order === 'inTurn';
    var dueAt = input.dueInHours ? new Date(Date.now() + Number(input.dueInHours) * 3600000).toISOString() : null;
    approvers.forEach(function(a, i) {
      rows.push(Object.assign({}, base, {
        kind: 'approval', position: i, status: inTurn && i > 0 ? 'queued' : 'open',
        assigneeUserId: a.user || null, assigneeRole: a.role || null, assigneeEmail: a.email || null,
        dueAt: inTurn && i > 0 ? null : dueAt, escalateTo: input.escalateTo || null
      }));
    });
  }
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var opening = rows[i].status === 'open';
    var row = Object.assign({ id: generateId(), openedAt: opening ? now() : null }, rows[i]);
    // Its reminders, in real times from now — only once it is open: an
    // approver waiting their turn is not late yet.
    if (opening) Object.assign(row, planned(input.reminders, Date.now(), row.dueAt));
    var task = await db.model('WorkflowTask').query().insert(row);
    out.push(task);
    if (task.status === 'open') tell('created', task, told);
  }
  if (nobody && notices.isOn() && out[0]) {
    await notices.queue({ event: 'nobody', task: out[0], to: [{ role: 'admin' }],
      info: { case: about, rule: nobody, reason: 'Nobody fits the rule for "' + (out[0].title || step.stepKey) + '".' }, key: 'assign' });
  }
  return out;
}

/** The case a run is for ({} when it is not one). */
function caseOf(run) {
  return (run && run.triggerData && run.triggerData.case) || {};
}

function mtOfRow(row) {
  row = row || {};
  return { mtId1: row.mtId1 || null, mtId2: row.mtId2 || null, mtId3: row.mtId3 || null, mtId4: row.mtId4 || null };
}

var WHO_KINDS = ['owner', 'role', 'field', 'person'];
var MODES = ['any', 'all', 'inTurn'];

/**
 * A step's `assign`, as kept: { who: [{ kind, value, scope }], mode }. `kind`
 * owner (who raised the case), role (holders of a role — `scope` plant or
 * client), field (people named on the record, e.g. its D1 team), person (a user
 * id or an email). `mode`: any one of them (default), all, or each in turn.
 */
function assignOf(raw) {
  raw = raw && typeof raw === 'object' ? raw : {};
  var who = (Array.isArray(raw.who) ? raw.who : []).map(function(w) {
    if (!w || WHO_KINDS.indexOf(w.kind) === -1) return null;
    var out = { kind: w.kind };
    if (w.kind !== 'owner') {
      var v = String(w.value == null ? '' : w.value).trim();
      if (!v) return null;
      out.value = v;
    }
    if (w.kind === 'role') out.scope = w.scope === 'client' ? 'client' : 'plant';
    return out;
  }).filter(Boolean);
  return { who: who, mode: MODES.indexOf(raw.mode) > -1 ? raw.mode : 'any' };
}

/** The host's people for a rule: unique, each with a user id or an email. */
async function resolvePeople(rule, ctx) {
  if (!resolver || !rule.who.length) return [];
  var found;
  try {
    found = await resolver(rule, ctx);
  } catch (err) {
    console.error('[workflow] could not find who "' + ctx.stepKey + '" is for:', err.message);
    found = [];
  }
  var seen = {};
  return (Array.isArray(found) ? found : []).map(function(p) {
    if (!p || (!p.userId && !p.email)) return null;
    var key = p.userId ? 'u:' + p.userId : 'e:' + String(p.email).toLowerCase();
    if (seen[key]) return null;
    seen[key] = true;
    return { userId: p.userId ? String(p.userId) : null, email: p.email ? String(p.email).trim().toLowerCase() : null, name: p.name ? String(p.name).slice(0, 255) : null };
  }).filter(Boolean);
}

/** When a step with a lead time ({ after, unit }) is due, opening at fromMs. */
function dueFrom(leadTime, fromMs) {
  var ms = delayOf(leadTime);
  return ms ? new Date(fromMs + ms).toISOString() : null;
}

// ── the inbox ─────────────────────────────────────────────────────────────

/**
 * GET /tasks/mine — open tasks for this user, their roles, or anyone in the
 * company, plus the ones they have taken; due first, then oldest. Paged.
 */
async function listMine(user, opts) {
  opts = opts || {};
  if (!user || !user.id) return { total: 0, tasks: [] };
  var roles = Array.isArray(user.roles) ? user.roles : [];
  var limit = Math.min(Math.max(parseInt(opts.limit, 10) || 50, 1), 200);
  var offset = Math.max(parseInt(opts.offset, 10) || 0, 0);
  var everything = roles.indexOf('Super Admin') > -1;

  var mine = function(q) {
    q.whereIn('status', ['open', 'claimed']);
    if (everything) return q;
    return q.where(function(w) {
      w.where({ assigneeUserId: user.id });
      if (emailOf(user)) w.orWhere({ assigneeEmail: emailOf(user) });
      w.orWhere(function(r) { r.whereNull('assigneeUserId').whereNull('assigneeEmail').whereIn('assigneeRole', roles.length ? roles : ['']); })
        .orWhere(function(n) { n.whereNull('assigneeUserId').whereNull('assigneeEmail').whereNull('assigneeRole'); })
        .orWhere({ claimedBy: user.id });
      // Given to them too by an escalation that kept it with the first person.
      w.orWhereRaw('"alsoFor" @> ?::jsonb', [JSON.stringify([{ userId: user.id }])]);
      if (emailOf(user)) w.orWhereRaw('"alsoFor" @> ?::jsonb', [JSON.stringify([{ email: emailOf(user) }])]);
      roles.forEach(function(role) { w.orWhereRaw('"alsoFor" @> ?::jsonb', [JSON.stringify([{ role: role }])]); });
    });
  };
  var total = await mine(db.model('WorkflowTask').query()).resultSize();
  var tasks = await mine(db.model('WorkflowTask').query())
    // Urgent first, then by when it is due, then the oldest.
    .orderByRaw('"urgent" DESC, "dueAt" ASC NULLS LAST, COALESCE("openedAt", "recordCreatedDate") ASC').limit(limit).offset(offset);

  var wfIds = Array.from(new Set(tasks.map(function(t) { return t.workflowId; })));
  var workflows = wfIds.length ? await db.model('Workflow').query().whereIn('id', wfIds) : [];
  var nameOf = {};
  workflows.forEach(function(w) { nameOf[w.id] = w.name; });
  var runIds = Array.from(new Set(tasks.map(function(t) { return t.runId; })));
  var runs = runIds.length ? await db.model('WorkflowRun').query().whereIn('id', runIds) : [];
  var periodOf = {};
  var subjectOf = {};
  runs.forEach(function(r) {
    periodOf[r.id] = r.triggerData && r.triggerData.window ? r.triggerData.window : null;
    // A case's run (cases.start): the record it is about, so the host can
    // open that record from the inbox and answer there.
    var c = r.triggerData && r.triggerData.case;
    subjectOf[r.id] = c && c.subjectType ? { caseId: c.id, type: c.subjectType, id: c.subjectId } : null;
  });
  var srIds = tasks.map(function(t) { return t.stepRunId; });
  var stepRuns = srIds.length ? await db.model('WorkflowStepRun').query().whereIn('id', srIds) : [];
  var inputOf = {};
  stepRuns.forEach(function(sr) { inputOf[sr.id] = sr.input || {}; });

  return {
    total: total,
    tasks: tasks.map(function(t) {
      var input = inputOf[t.stepRunId] || {};
      return {
        id: t.id, runId: t.runId, workflowId: t.workflowId, workflowName: nameOf[t.workflowId] || null,
        stepKey: t.stepKey, title: t.title, kind: t.kind, status: t.status,
        assigneeUserId: t.assigneeUserId, assigneeRole: t.assigneeRole, assigneeEmail: t.assigneeEmail || null,
        claimedBy: t.claimedBy, mine: t.claimedBy === user.id, dueAt: t.dueAt,
        urgent: Boolean(t.urgent),
        // When it opened, as an instant (0022); older tasks have only the plain
        // recordCreatedDate, which a non-UTC server reads back shifted.
        since: t.openedAt || t.recordCreatedDate,
        // The period the case is for, when what started it had one ("September").
        period: periodOf[t.runId] || null,
        // The record a case is about ({ caseId, type, id }); null for a run with no case.
        subject: subjectOf[t.runId] || null,
        // What the answer screen needs: the screen and its buttons, or the
        // two an approval always has.
        screen: t.kind === 'screen' ? (input.screen || null) : null,
        buttons: t.kind === 'screen' ? require('./flows').buttonsOf(input.buttons)
          : [{ key: 'approved', label: 'Approve' }, { key: 'rejected', label: 'Reject' }],
        given: t.kind === 'screen' && input.values && typeof input.values === 'object' ? input.values : {}
      };
    })
  };
}

async function loadTask(id) {
  var task = await db.model('WorkflowTask').query().findById(id);
  if (!task) throw fail(404, 'TASK_NOT_FOUND', 'No task "' + id + '".');
  return task;
}

// ── taking one ────────────────────────────────────────────────────────────

/** Take a task so nobody else works on it. Only one person wins. */
async function claim(id, user) {
  var task = await loadTask(id);
  if (!isFor(task, user)) throw fail(403, 'NOT_YOURS', 'This task is for ' + forWhom(task) + '.');
  if (task.status === 'claimed' && task.claimedBy === user.id) return task;
  var taken = await db.model('WorkflowTask').query().findById(id).where({ status: 'open' })
    .patch({ status: 'claimed', claimedBy: user.id, claimedAt: now() });
  if (!taken) {
    var current = await loadTask(id);
    if (current.status === 'claimed') throw fail(409, 'TASK_CLAIMED', 'Someone else has already taken this task.');
    throw fail(409, 'TASK_CLOSED', 'This task is no longer open.');
  }
  return loadTask(id);
}

/** Put a taken task back for everyone it is for. */
async function release(id, user) {
  var task = await loadTask(id);
  var roles = (user && Array.isArray(user.roles)) ? user.roles : [];
  if (task.claimedBy !== (user && user.id) && roles.indexOf('Super Admin') === -1) {
    throw fail(403, 'NOT_YOURS', 'Only the person who took this task can put it back.');
  }
  await db.model('WorkflowTask').query().findById(id).where({ status: 'claimed' })
    .patch({ status: 'open', claimedBy: null, claimedAt: null });
  return loadTask(id);
}

// ── answering ─────────────────────────────────────────────────────────────

/**
 * Answer a task. A screen goes through the screens facade (its roles and
 * buttons apply, and the submitted values are the step's output). An
 * approval records Approve or Reject, and goes on when its rule is met.
 *
 * body: { decision: 'approved'|'rejected', comment }  for an approval
 *       { values, action, recordId }                  for a screen
 */
async function answer(id, body, user) {
  body = body || {};
  var task = await loadTask(id);
  if (!isFor(task, user)) throw fail(403, 'NOT_YOURS', 'This task is for ' + forWhom(task) + '.');
  if (task.status === 'claimed' && task.claimedBy !== user.id) throw fail(409, 'TASK_CLAIMED', 'Someone else has taken this task.');
  if (task.status === 'withdrawn') throw fail(409, 'TASK_CLOSED', 'This task is no longer needed: the case went ahead without it.');
  if (task.status !== 'open' && task.status !== 'claimed') throw fail(409, 'TASK_CLOSED', 'This task is no longer open.');

  if (task.kind === 'screen') {
    return require('./flows').submitRun(task.runId, {
      values: body.values, action: body.action, note: body.note, recordId: body.recordId, stepKey: task.stepKey
    }, { user: user });
  }
  return answerApproval(task, body, user);
}

async function answerApproval(task, body, user) {
  var decision = body.decision === 'approved' || body.decision === 'rejected' ? body.decision : null;
  if (!decision) throw fail(400, 'DECISION_REQUIRED', 'Say approved or rejected.');
  var comment = body.comment === undefined || body.comment === null ? null : String(body.comment);
  if (decision === 'rejected' && !(comment && comment.trim())) {
    throw fail(400, 'REASON_REQUIRED', 'Say why it is rejected, so the person who raised it knows what to fix.');
  }

  var runner = require('./workflowRunner');
  var run = await db.model('WorkflowRun').query().findById(task.runId);
  var stepRun = await db.model('WorkflowStepRun').query().findById(task.stepRunId);
  var input = (stepRun && stepRun.input) || {};

  // FOUR EYES: not the person who started the case, not someone who acted at
  // the steps it names, and not someone who already answered this approval.
  if (run.recordCreatedBy && run.recordCreatedBy === user.id) {
    throw fail(403, 'NOT_SAME_PERSON', 'You started this case, so someone else approves it.');
  }
  var barred = String(input.notSame || '').split(',').map(function(s) { return s.trim(); }).filter(Boolean);
  if (barred.length) {
    var acted = await db.model('WorkflowStepRun').query().where({ runId: run.id, actorUserId: user.id }).whereIn('stepKey', barred).resultSize();
    if (acted) throw fail(403, 'NOT_SAME_PERSON', 'You worked on an earlier step of this case, so someone else approves it.');
  }

  var resolved = await db.conn().transaction(async function(trx) {
    // The same lock a meeting point takes: two approvers answering in the same
    // second queue, and only one of them can be the answer that decides it.
    await trx.raw('SELECT "id" FROM "workflow_runs" WHERE "id" = ? FOR UPDATE', [run.id]);
    var all = await db.model('WorkflowTask').query(trx).where({ stepRunId: task.stepRunId }).orderBy('position');
    var mine = all.filter(function(t) { return t.id === task.id; })[0];
    if (!mine || LIVE.indexOf(mine.status) === -1 || mine.status === 'queued') throw fail(409, 'TASK_CLOSED', 'This task is no longer open.');
    if (all.some(function(t) { return t.status === 'done' && t.decidedBy === user.id; })) {
      throw fail(409, 'ALREADY_ANSWERED', 'You have already answered this approval.');
    }
    await db.model('WorkflowTask').query(trx).findById(task.id).patch({
      status: 'done', decidedBy: user.id, decidedAt: now(), decision: decision, comment: comment
    });
    mine.status = 'done'; mine.decidedBy = user.id; mine.decision = decision; mine.comment = comment; mine.decidedAt = now();

    var verdict = verdictOf(input, all);
    if (!verdict.go) {
      // In turn: the next approver's task opens once this one approves (or,
      // collecting, once this one answers at all).
      if (input.order === 'inTurn' && (decision === 'approved' || input.onReject === 'collect')) {
        var next = all.filter(function(t) { return t.status === 'queued'; })[0];
        if (next) {
          var due = input.dueInHours ? new Date(Date.now() + Number(input.dueInHours) * 3600000).toISOString() : null;
          await db.model('WorkflowTask').query(trx).findById(next.id)
            .patch(Object.assign({ status: 'open', dueAt: due, openedAt: now() }, planned(input.reminders, Date.now())));
          next.status = 'open';
          return { opened: next };
        }
      }
      return null;
    }
    await withdraw(db.model('WorkflowTask').query(trx).where({ stepRunId: task.stepRunId }));
    return { output: verdict.output };
  });

  if (resolved && resolved.opened) tell('created', resolved.opened);
  if (resolved && resolved.output) {
    var key = await db.model('WorkflowResumeKey').query().findById(task.resumeKeyId);
    await runner.resumeByKey(key.key, resolved.output, { actor: user.id });
  }
  return loadTask(task.id);
}

/**
 * Is the approval decided? The meeting point's rule, counted over tasks:
 * enough approvals, or (stopping on a reject) one reject, or not enough left
 * to reach it — or, collecting, everyone has answered.
 */
function verdictOf(input, all) {
  var answered = all.filter(function(t) { return t.status === 'done'; });
  var pending = all.filter(function(t) { return t.status === 'open' || t.status === 'claimed' || t.status === 'queued'; }).length;
  var approved = answered.filter(function(t) { return t.decision === 'approved'; }).length;
  var rejected = answered.filter(function(t) { return t.decision === 'rejected'; }).length;
  var need = approval.check(input).need;
  var enough = approval.needed(need, all.length);
  var stop = input.onReject !== 'collect';
  var go = approved >= enough || (stop && (rejected > 0 || approved + pending < enough)) || pending === 0;
  return {
    go: go,
    output: {
      decision: approved >= enough && !(stop && rejected > 0) ? 'approved' : 'rejected',
      approved: approved, rejected: rejected,
      answers: answered.map(function(t) {
        return { by: t.decidedBy, role: t.assigneeRole || null, email: t.assigneeEmail || null, decision: t.decision, comment: t.comment || null, at: t.decidedAt };
      })
    }
  };
}

// ── what the engine does to tasks as a run moves ───────────────────────────

/** Tasks no longer needed — their wait was answered another way, or the case ended. */
function withdraw(query) {
  return query.whereIn('status', LIVE).patch({ status: 'withdrawn' });
}

/**
 * A screen's task is done when its key is answered (by whoever submitted it);
 * every other live task on that key is withdrawn. Inside resumeByKey's
 * transaction.
 */
async function closeForKey(trx, resumeKeyId, actor, output) {
  if (actor) {
    var note = (output && output.note) || null;
    var live = await db.model('WorkflowTask').query(trx).where({ resumeKeyId: resumeKeyId, kind: 'screen' }).whereIn('status', LIVE);
    for (var i = 0; i < live.length; i++) {
      var t = live[i];
      var patch = { status: 'done', decidedBy: actor, decidedAt: now(), decision: (output && output.action) || null };
      // The note goes on the task of the person who pressed the button.
      if (note && (t.assigneeUserId === actor || live.length === 1)) {
        patch.comment = note;
        patch.history = noted(t, { event: 'answered', by: actor, action: patch.decision, note: note });
      }
      await db.model('WorkflowTask').query(trx).findById(t.id).patch(patch);
    }
  }
  await withdraw(db.model('WorkflowTask').query(trx).where({ resumeKeyId: resumeKeyId }));
}

/**
 * One person's part of a step for all of them, or each in turn, is done.
 * Under the run's lock, so two people finishing in the same second cannot
 * both think the other is still working. Returns { remaining, opened }: how
 * many are still to do it, and the next in turn if one opened.
 */
async function finishPart(runId, resumeKeyId, taskId, user, input, action) {
  var res = await db.conn().transaction(async function(trx) {
    await trx.raw('SELECT "id" FROM "workflow_runs" WHERE "id" = ? FOR UPDATE', [runId]);
    var all = await db.model('WorkflowTask').query(trx).where({ resumeKeyId: resumeKeyId }).orderBy('position');
    var mine = all.filter(function(t) { return t.id === taskId; })[0];
    if (!mine || (mine.status !== 'open' && mine.status !== 'claimed')) throw fail(409, 'TASK_CLOSED', 'Your part of this step is already done.');
    var left = all.filter(function(t) { return t.id !== taskId && LIVE.indexOf(t.status) > -1; });
    // The last one: leave the task to the resume, which closes it.
    if (!left.length) return { remaining: 0 };
    await db.model('WorkflowTask').query(trx).findById(taskId).patch({
      status: 'done', decidedBy: user ? user.id : null, decidedAt: now(), decision: action || 'done'
    });
    var opened = null;
    var assign = input.assign || {};
    if (assign.mode === 'inTurn' && !left.some(function(t) { return t.status === 'open' || t.status === 'claimed'; })) {
      var next = left.filter(function(t) { return t.status === 'queued'; })[0];
      if (next) {
        var due = dueFrom(input.leadTime, Date.now());
        await db.model('WorkflowTask').query(trx).findById(next.id)
          .patch(Object.assign({ status: 'open', openedAt: now(), dueAt: due }, planned(input.reminders, Date.now(), due)));
        opened = next.id;
      }
    }
    return { remaining: left.length, opened: opened };
  });
  if (res.opened) tell('created', await loadTask(res.opened));
  return res;
}

// ── admin ─────────────────────────────────────────────────────────────────

/** Give a task to someone else: { userId } or { role }, with a reason. */
async function reassign(id, to, opts) {
  opts = opts || {};
  if (!opts.reason || !String(opts.reason).trim()) throw fail(400, 'REASON_REQUIRED', 'Say why it is being reassigned.');
  to = to || {};
  if (!to.userId && !to.role) throw fail(400, 'ASSIGNEE_REQUIRED', 'Say who gets it: { userId } or { role }.');
  var task = await loadTask(id);
  if (task.status !== 'open' && task.status !== 'claimed' && task.status !== 'queued') throw fail(409, 'TASK_CLOSED', 'This task is no longer open.');
  await db.model('WorkflowTask').query().findById(id).patch({
    assigneeUserId: to.userId || null, assigneeRole: to.userId ? null : to.role, assigneeEmail: null,
    status: task.status === 'claimed' ? 'open' : task.status, claimedBy: null, claimedAt: null,
    history: noted(task, { what: 'reassigned', by: opts.actor || null, reason: String(opts.reason),
      from: forWhom(task),
      to: to.userId ? 'user:' + to.userId : to.role })
  });
  var updated = await loadTask(id);
  tell('reassigned', updated, { key: 'ra' + Date.now(), reason: String(opts.reason) });
  return updated;
}

// ── the sweeper's part ─────────────────────────────────────────────────────

/**
 * Overdue tasks: the host is told once (a reminder), and a task with
 * escalateTo moves to that role. Across tenants, each in its own.
 */
async function sweepDue() {
  var stamp = now();
  var due = await db.model('WorkflowTask').unscopedQuery().whereIn('status', ['open', 'claimed'])
    .whereNotNull('dueAt').where('dueAt', '<', stamp)
    .where(function(q) { q.whereNull('remindedAt').orWhere(function(e) { e.whereNotNull('escalateTo').whereNull('escalatedAt'); }); })
    .limit(100);
  var out = [];
  for (var i = 0; i < due.length; i++) {
    var t = due[i];
    var patch = {};
    var events = [];
    if (!t.remindedAt) { patch.remindedAt = stamp; events.push('due'); }
    if (t.escalateTo && !t.escalatedAt) {
      Object.assign(patch, {
        escalatedAt: stamp, assigneeRole: t.escalateTo, assigneeUserId: null, assigneeEmail: null, status: 'open', claimedBy: null, claimedAt: null,
        history: noted(t, { what: 'escalated', by: null, reason: 'Not answered by its due time',
          from: forWhom(t), to: t.escalateTo })
      });
      events.push('escalated');
    }
    var changed = await db.model('WorkflowTask').unscopedQuery().findById(t.id).whereIn('status', ['open', 'claimed']).patch(patch);
    if (!changed) continue;
    var fresh = await db.model('WorkflowTask').unscopedQuery().findById(t.id);
    events.forEach(function(e) { tell(e, fresh); });
    out.push({ taskId: t.id, events: events });
  }
  return out;
}

// ── reminders & escalation ─────────────────────────────────────────────────
//
// A task step (approval, screen) may carry `reminders`:
//
//   { remind:   [{ after: 8, unit: 'hours', by: ['email', 'app'] }, …],
//     escalate: { after: 1, unit: 'days', to: { kind: 'role', value: 'Plant Head' }, keep: true } }
//
// `to.kind` is 'person' (an email or a user id), 'role', or 'value' — picked
// from an earlier step, already resolved to text by the time the task opens.
// `keep`: the first person can still answer (true), or it is taken from them.
//
// When the task opens this becomes its plan in real times (`nudges`), and
// `nextNudgeAt` the soonest thing still due. The engine's sweep (the pass that
// already wakes waits — no timer of its own) sends what is due. Answered,
// withdrawn or cancelled, a task leaves 'open'/'claimed' and is never read
// again: no reminder after a decision, and nothing to take down.

var UNIT_MS = { minutes: 60000, hours: 3600000, days: 86400000 };

/** "8 hours", "1 day" — how a wait reads in a message. */
function waitedWords(after, unit) {
  var n = Number(after);
  var word = unit === 'minutes' ? 'minute' : unit === 'days' ? 'day' : 'hour';
  return n + ' ' + word + (n === 1 ? '' : 's');
}

function delayOf(entry) {
  var n = Number(entry && entry.after);
  var ms = UNIT_MS[entry && entry.unit] || UNIT_MS.hours;
  return n > 0 ? n * ms : null;
}

/**
 * The plan for one task opening at `fromMs`: { nudges, nextNudgeAt }, or
 * nothing when the step asks for none. Rows that cannot be timed (no number)
 * are left out rather than guessed.
 *
 *   from:     'open' (default) — counted from when the task opened; 'due' —
 *             from its due date (a step's lead time), when it has one
 *   remind:   [{ after, unit, by, cc }] — each once
 *   repeat:   { every, unit, by, cc, times } — then again every so often
 *             until it is done (at most `times`, default 50)
 *   escalate: one level { after, unit, to, cc, keep } or a list of them —
 *             each level once, in time order
 */
function planNudges(reminders, fromMs, dueAt) {
  if (!reminders || typeof reminders !== 'object') return null;
  var base = reminders.from === 'due' && dueAt ? Date.parse(dueAt) : fromMs;
  if (!isFinite(base)) base = fromMs;
  var remind = (Array.isArray(reminders.remind) ? reminders.remind : []).map(function(r) {
    var ms = delayOf(r);
    if (!ms) return null;
    return { at: new Date(base + ms).toISOString(), after: Number(r.after), unit: r.unit || 'hours', by: channelsOf(r.by), cc: whoList(r.cc), sentAt: null };
  }).filter(Boolean);
  var repeat = null;
  if (reminders.repeat && delayOf({ after: reminders.repeat.every, unit: reminders.repeat.unit })) {
    var every = delayOf({ after: reminders.repeat.every, unit: reminders.repeat.unit });
    var lastAt = remind.length ? Date.parse(remind[remind.length - 1].at) : base;
    var times = parseInt(reminders.repeat.times, 10);
    repeat = {
      every: Number(reminders.repeat.every), unit: reminders.repeat.unit || 'days',
      by: channelsOf(reminders.repeat.by), cc: whoList(reminders.repeat.cc),
      nextAt: new Date(lastAt + every).toISOString(), left: times > 0 ? Math.min(times, 500) : 50, sent: 0
    };
  }
  var levels = (Array.isArray(reminders.escalate) ? reminders.escalate : reminders.escalate ? [reminders.escalate] : []).map(function(e, i) {
    if (!e || !delayOf(e) || !e.to) return null;
    var to = whoOf(e.to);
    if (!to) return null;
    return {
      level: i + 1, at: new Date(base + delayOf(e)).toISOString(), after: Number(e.after), unit: e.unit || 'hours',
      to: to, cc: whoList(e.cc), keep: e.keep !== false, doneAt: null
    };
  }).filter(Boolean).sort(function(a, b) { return a.at < b.at ? -1 : a.at > b.at ? 1 : 0; });
  if (!remind.length && !repeat && !levels.length) return null;
  // One escalation is kept as one, as it always was; several as a list.
  var escalate = Array.isArray(reminders.escalate) ? levels : (levels[0] || null);
  var nudges = { from: reminders.from === 'due' ? 'due' : 'open', remind: remind, repeat: repeat, escalate: escalate };
  return { nudges: nudges, nextNudgeAt: nextOf(nudges) };
}

function channelsOf(by) {
  var list = (Array.isArray(by) ? by : []).filter(function(c) { return c === 'email' || c === 'app' || c === 'phone'; });
  return list.length ? list : ['email', 'app'];
}

/**
 * One person or group a reminder or escalation names: { kind, value, scope }.
 * kind role (scope plant | client), person (an email or a user id), value (a
 * value from an earlier step, resolved to text by now), owner (who raised the
 * case). Anything else is left out.
 */
function whoOf(w) {
  if (!w || typeof w !== 'object') return null;
  var kind = w.kind || 'role';
  if (kind === 'owner') return { kind: 'owner' };
  var v = String(w.value == null ? '' : w.value).trim();
  if (!v || ['role', 'person', 'value'].indexOf(kind) === -1) return null;
  var out = { kind: kind, value: v };
  if (kind === 'role') out.scope = w.scope === 'client' ? 'client' : 'plant';
  return out;
}

function whoList(list) {
  return (Array.isArray(list) ? list : list ? [list] : []).map(whoOf).filter(Boolean);
}

/** A who as a notice addresses it — the host turns roles and the owner into people. */
function recipientOfWho(w, about) {
  if (!w) return null;
  if (w.kind === 'owner') return about && about.ownerUserId ? { userId: about.ownerUserId, owner: true } : { owner: true };
  if (w.kind === 'role') return { role: w.value, scope: w.scope || 'plant' };
  return w.value.indexOf('@') > -1 ? { email: w.value.toLowerCase() } : { userId: w.value };
}

function planned(reminders, fromMs, dueAt) {
  var plan = planNudges(reminders, fromMs, dueAt);
  return plan ? { nudges: plan.nudges, nextNudgeAt: plan.nextNudgeAt } : {};
}

/** The escalation levels of a plan — a list, or the one an older task kept. */
function levelsOf(nudges) {
  var e = nudges && nudges.escalate;
  return Array.isArray(e) ? e : e ? [e] : [];
}

/** The soonest thing in a plan not yet done, or null. */
function nextOf(nudges) {
  var times = [];
  ((nudges && nudges.remind) || []).forEach(function(r) { if (!r.sentAt) times.push(r.at); });
  if (nudges && nudges.repeat && nudges.repeat.left > 0 && nudges.repeat.nextAt) times.push(nudges.repeat.nextAt);
  levelsOf(nudges).forEach(function(e) { if (!e.doneAt) times.push(e.at); });
  times.sort();
  return times[0] || null;
}

/** Who an escalation gives the task to, as a task stores it. */
function assigneeOf(to, about) {
  if (to && to.kind === 'owner') return about && about.ownerUserId ? { userId: about.ownerUserId } : null;
  var v = String((to && to.value) || '').trim();
  if (!v) return null;
  if (to.kind === 'role') return { role: v };
  // A person, or a value from an earlier step: an address, else a user id.
  return v.indexOf('@') > -1 ? { email: v.toLowerCase() } : { userId: v };
}

function whoWords(a) {
  if (!a) return 'anyone';
  return a.role || a.email || (a.userId ? 'user:' + a.userId : 'anyone');
}

/** One line on the step's run log, in words: what happened to its task. */
async function logOnStep(stepRunId, message) {
  try {
    var sr = await db.model('WorkflowStepRun').unscopedQuery().findById(stepRunId).select('id', 'log');
    if (!sr) return;
    var lines = (sr.log || []).concat([{ at: now(), level: 'info', message: message }]).slice(-300);
    await db.model('WorkflowStepRun').unscopedQuery().findById(stepRunId).patch({ log: lines });
  } catch (err) {
    console.error('[workflow] could not note on the step:', err.message);
  }
}

/**
 * Send what is due: reminders, then escalations. Across tenants. A task is
 * CLAIMED by moving its nextNudgeAt with a conditional update — only the
 * process whose update landed sends — so two API processes remind once.
 */
async function sweepNudges(at) {
  var stamp = (at instanceof Date ? at : new Date()).toISOString();
  var stampMs = Date.parse(stamp);
  var Task = db.model('WorkflowTask');
  var due = await Task.unscopedQuery().whereIn('status', ['open', 'claimed'])
    .whereNotNull('nextNudgeAt').where('nextNudgeAt', '<=', stamp).limit(100);
  var out = [];
  for (var i = 0; i < due.length; i++) {
    var t = due[i];
    var nudges = JSON.parse(JSON.stringify(t.nudges || {}));
    var reminders = [];
    (nudges.remind || []).forEach(function(r) {
      if (!r.sentAt && r.at <= stamp) { r.sentAt = stamp; reminders.push(r); }
    });
    // AGAIN AND AGAIN UNTIL DONE: the next one counted from NOW, so a server
    // that was down for a week sends one reminder, not seven.
    var rep = nudges.repeat;
    if (rep && rep.left > 0 && rep.nextAt && rep.nextAt <= stamp) {
      reminders.push({ after: rep.every * (rep.sent + 1), unit: rep.unit, by: rep.by, cc: rep.cc, repeat: true });
      rep.sent = (rep.sent || 0) + 1;
      rep.left -= 1;
      rep.nextAt = rep.left > 0 ? new Date(stampMs + delayOf({ after: rep.every, unit: rep.unit })).toISOString() : null;
    }
    var levels = levelsOf(nudges);
    var dueLevels = levels.filter(function(e) { return !e.doneAt && e.at <= stamp; });
    dueLevels.forEach(function(e) { e.doneAt = stamp; });

    var about = null;
    if (dueLevels.length || reminders.some(function(r) { return (r.cc || []).length; })) about = await caseOfTask(t);

    var patch = { nudges: nudges, nextNudgeAt: nextOf(nudges) };
    var history = t.history || [];
    // ONE MESSAGE PER PASS: two reminder rows both due (the server was down)
    // are one reminder, by every channel either asked for.
    var reminder = null;
    if (reminders.length) {
      var last = reminders[reminders.length - 1];
      var by = Array.from(new Set([].concat.apply([], reminders.map(function(r) { return r.by || []; }))));
      var cc = uniqueWho([].concat.apply([], reminders.map(function(r) { return r.cc || []; })));
      // How long it has waited: the row's own words ("8 hours"); a repeat, the real time since it opened.
      reminder = { by: by, waited: last.repeat ? (waitedSince(t, stampMs) || waitedWords(last.after, last.unit)) : waitedWords(last.after, last.unit), cc: cc };
      history = history.concat([{ at: stamp, what: 'reminded', by: null, channels: by, waited: reminder.waited, to: forWhom(t) }]);
    }
    var escalations = [];
    dueLevels.forEach(function(esc) {
      var target = assigneeOf(esc.to, about);
      if (!target) return;
      var from = forWhom(Object.assign({}, t, patch.assigneeRole !== undefined ? patch : {}));
      var e = { level: esc.level || 1, from: from, to: whoWords(target), keep: esc.keep, waited: waitedWords(esc.after, esc.unit),
        toWho: esc.to, cc: esc.cc || [] };
      if (esc.keep) {
        var also = (patch.alsoFor || t.alsoFor || []).slice();
        if (!also.some(function(a) { return JSON.stringify(a) === JSON.stringify(target); })) also.push(target);
        patch.alsoFor = also;
      } else {
        Object.assign(patch, {
          assigneeUserId: target.userId || null, assigneeRole: target.role || null, assigneeEmail: target.email || null, assigneeName: null,
          status: 'open', claimedBy: null, claimedAt: null
        });
      }
      history = history.concat([{ at: stamp, what: 'escalated', by: null, level: e.level,
        reason: 'Not done after ' + e.waited, from: from, to: e.to, keep: esc.keep }]);
      escalations.push(e);
    });
    patch.history = history;
    var claimed = await Task.unscopedQuery().findById(t.id).whereIn('status', ['open', 'claimed'])
      .where('nextNudgeAt', t.nextNudgeAt).patch(patch);
    if (!claimed) continue;
    var fresh = await Task.unscopedQuery().findById(t.id);
    if (reminder) {
      tell('reminder', fresh, { by: reminder.by, waited: reminder.waited, key: 'r' + stamp,
        noticeCc: reminder.cc.map(function(w) { return recipientOfWho(w, about); }).filter(Boolean) });
      await logOnStep(t.stepRunId, 'Reminded ' + forWhom(t) + ' (' + reminder.by.join(', ') + '): waiting ' + reminder.waited);
    }
    // A STEP FOR SEVERAL PEOPLE (assign: one task each) escalates ONCE: the
    // Controller hears that D1 is late, not once per person on it. The first
    // of its tasks to get there sends it, copying everyone still waiting;
    // the others only take the change on their own task.
    var siblings = escalations.length
      ? await Task.unscopedQuery().where({ stepRunId: t.stepRunId }).whereIn('status', ['open', 'claimed']).whereNot('id', t.id)
      : [];
    for (var j = 0; j < escalations.length; j++) {
      var esc2 = escalations[j];
      var sent = siblings.some(function(sib) {
        return (sib.history || []).some(function(h) { return h.what === 'escalated' && h.level === esc2.level; });
      });
      // The escalation goes TO whoever it names, with the people it was
      // waiting on and the level's CC copied — they hear it moved.
      var to = [recipientOfWho(esc2.toWho, about)];
      var waiting = esc2.keep ? [notices.recipientOf(t)].concat(siblings.map(function(sib) { return notices.recipientOf(sib); })) : [];
      var ccList = uniqueReaders(esc2.cc.map(function(w) { return recipientOfWho(w, about); }).concat(waiting));
      // Who it waited on, by name: "Riya, Arjun" — the notice is read by people.
      var waitedOn = siblings.length ? whoWaiting(fresh, siblings) : (fresh.assigneeName || esc2.from);
      tell('escalated', fresh, { from: waitedOn, to: esc2.to, keep: esc2.keep, waited: esc2.waited, level: esc2.level,
        noticeTo: to, noticeCc: ccList, key: 'e' + esc2.level, noticeOnce: siblings.length ? t.stepRunId : null });
      if (sent) continue;
      await logOnStep(t.stepRunId, (esc2.keep ? 'Also given to ' : 'Given to ') + esc2.to +
        ': not done after ' + esc2.waited + ' by ' + waitedOn);
    }
    out.push({ taskId: t.id, reminded: Boolean(reminder), escalated: escalations.length > 0 });
  }
  return out;
}

/** The readers, each once (by user, else email, else role). */
function uniqueReaders(list) {
  var seen = {};
  return (list || []).filter(function(r) {
    if (!r) return false;
    var id = r.userId ? 'u:' + r.userId : r.email ? 'e:' + String(r.email).toLowerCase() : r.role ? 'r:' + r.role + ':' + (r.scope || '') : JSON.stringify(r);
    if (seen[id]) return false;
    seen[id] = true;
    return true;
  });
}

/** "Riya, Arjun" — everyone a shared step is still waiting on. */
function whoWaiting(task, siblings) {
  return [task].concat(siblings).map(function(x) { return x.assigneeName || forWhom(x); }).join(', ');
}

/** "3 days" — how long a task has waited since it opened, as a reminder says it. */
function waitedSince(task, atMs) {
  var opened = Date.parse(task.openedAt || '');
  if (!isFinite(opened)) return null;
  var mins = Math.max(0, Math.round((atMs - opened) / 60000));
  if (mins >= 2880) return waitedWords(Math.floor(mins / 1440), 'days');
  if (mins >= 120) return waitedWords(Math.floor(mins / 60), 'hours');
  return waitedWords(mins, 'minutes');
}

function uniqueWho(list) {
  var seen = {};
  return list.filter(function(w) { var k = JSON.stringify(w); if (seen[k]) return false; seen[k] = true; return true; });
}

/** The case a task's run is for ({} when none). */
async function caseOfTask(task) {
  var run = await db.model('WorkflowRun').unscopedQuery().findById(task.runId).select('id', 'triggerData');
  return caseOf(run);
}

module.exports = {
  afterPark: afterPark, listMine: listMine, claim: claim, release: release, answer: answer,
  reassign: reassign, sweepDue: sweepDue, closeForKey: closeForKey, withdraw: withdraw,
  setTaskHook: setTaskHook, verdictOf: verdictOf, isFor: isFor,
  planNudges: planNudges, sweepNudges: sweepNudges, setAssigneeResolver: setAssigneeResolver,
  assignOf: assignOf, dueFrom: dueFrom, LIVE: LIVE, finishPart: finishPart
};
