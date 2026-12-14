// PEOPLE ON A CASE'S STEPS, WHEN A STEP IS DONE, AND NOTICES THAT ARE NEVER
// LOST — through the real engine on a real Postgres.
//
//   publish refuses a step reachable without the steps it needs, and a "done
//   when" check nobody registered; a step's rule becomes one task per person
//   the host names, with their names; any one of them, all of them, or each in
//   turn; nobody found is said, not silent; the done check refuses by name; a
//   lead time sets the due date; a reminder counted from it repeats until done;
//   escalation levels go to whom they name with their CC; every message is a
//   notice — sent, retried, held, dropped when no longer needed.
//
// Needs WORKFLOW_TEST_PG = '{"host":"localhost","port":5432,"user":"…","password":"…"}'.
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

const PG = process.env.WORKFLOW_TEST_PG ? JSON.parse(process.env.WORKFLOW_TEST_PG) : null
if (!PG) {
  console.log('  skipped — set WORKFLOW_TEST_PG to run against Postgres')
  process.exit(0)
}

const { registerApplication, runWithMt } = require('@xeplr/db')
const actions = require('@xeplr/actions')
const engine = require('../index.js')
const flows = require('../lib/flows.js')
const cases = require('../lib/cases.js')
const tasks = require('../lib/tasks.js')
const notices = require('../lib/notices.js')

const results = []
const check = (n, c, extra) => { results.push(c); console.log((c ? '  ok   ' : '  FAIL ') + n + (c || extra === undefined ? '' : ' — ' + JSON.stringify(extra).slice(0, 600))) }
const refusal = (p) => p.then(() => null, (e) => e)

const STAMP = Date.now()
const WF_DB = 'xeplr_wf_people_test_' + STAMP
const S = STAMP % 100000
const PUNE = { mtId1: 'a' + S, mtId2: 'pune' + S }
const at = (fn) => runWithMt(PUNE, fn)

const OWNER = { id: 'owner1', roles: ['User'], email: 'owner@x.test' }
const RAHUL = { id: 'rahul', roles: ['Controller'], email: 'rahul@x.test' }
const ASHA = { id: 'asha', roles: ['Controller'], email: 'asha@x.test' }
const OTHER = { id: 'other', roles: ['User'], email: 'other@x.test' }

// THE HOST: who a rule names, and how a notice is sent.
const PEOPLE = {
  Controller: [{ userId: 'rahul', email: 'rahul@x.test', name: 'Rahul' }, { userId: 'asha', email: 'asha@x.test', name: 'Asha' }],
  Nobody: []
}
const resolved = []
const delivered = []
let deliverMode = 'ok'
registerApplication('xeplr-workflow-test')
await engine.startEngine({
  db: { name: WF_DB, connection: PG, connectionName: 'workflow_people_test',
    mts: { l1: { name: 'clientId', header: 'x-client-id' }, l2: { name: 'plantId', header: 'x-plant-id' } } },
  resolveAssignees: async (rule, ctx) => {
    resolved.push({ rule, ctx })
    const out = []
    rule.who.forEach((w) => {
      if (w.kind === 'owner') out.push({ userId: ctx.case.ownerUserId, email: 'owner@x.test', name: 'Owner' })
      if (w.kind === 'role') out.push(...(PEOPLE[w.value] || []))
    })
    return out
  },
  deliverNotice: async (n) => {
    delivered.push(n)
    if (deliverMode === 'throw') throw new Error('mail server down')
    if (deliverMode === 'held') { const e = new Error('Email is not set up'); e.held = true; throw e }
    if (deliverMode === 'nobody') return { nobody: true, reason: 'no addresses' }
    return { sentTo: (n.to || []).map((t) => t.email || t.role || t.userId) }
  }
})
const Task = engine.db.model('WorkflowTask')
const Notice = engine.db.model('WorkflowNotice')

const notDone = []
actions.register({ name: 'teamComplete', event: 'stepComplete', execute: async (ctx) => {
  notDone.push(ctx)
  return ctx.values && ctx.values.ok ? true : { done: false, message: 'Every mandatory team role needs someone.', missing: ['Team leader'] }
} })
actions.register({ name: 'notAStepCheck', event: 'decide', execute: () => 'x' })

const step = (stepKey, target, extra) => ({ stepKey, label: stepKey.toUpperCase(), screen: stepKey + '_screen', opensRecord: true,
  transitions: [{ when: null, target }], ...(extra || {}) })
let n = 0
const startCase = async (key) => (await cases.start({ subjectType: 'complaint', subjectId: 'c' + (++n), flowKey: key }, { user: OWNER })).case
const tasksOf = (runId) => Task.query().where({ runId }).orderBy('position')
const flow = async (key, steps) => {
  await flows.createFlow({ key, name: key }, { scope: 'default' })
  await flows.putFlow(key, { steps })
  return flows.publishFlow(key)
}

try {
  console.log('what publishing checks')
  await at(async () => {
    await flows.createFlow({ key: 'order', name: 'Order' }, { scope: 'default' })
    await flows.putFlow('order', { steps: [step('d1', 'd5'), step('d5', 'd4', { needs: ['d4'] }), step('d4', 'end_success')] })
    const early = await refusal(flows.publishFlow('order'))
    check('D5 before the D4 it needs is refused, by name', early && early.code && JSON.stringify(early.details || early.message).includes('D4'), early && (early.details || early.message))
    await flows.putFlow('order', { steps: [step('d1', 'd4'), step('d4', 'd5'), step('d5', 'end_success', { needs: ['d4'] })] })
    const ok = await flows.publishFlow('order')
    check('...and D4 then D5 publishes', ok && ok.status === 'published', ok && ok.status)
    const view = await flows.getFlow('order')
    check('a step keeps what it needs', JSON.stringify(view.steps[2].needs) === '["d4"]', view.steps[2])

    await flows.createFlow({ key: 'order2', name: 'Order 2' }, { scope: 'default' })
    await flows.putFlow('order2', { steps: [
      { ...step('d1', null), transitions: [{ when: { field: 'skip', op: '=', value: 'y' }, target: 'd5' }, { when: null, target: 'd4' }] },
      step('d4', 'd5'), step('d5', 'end_success', { needs: ['d4'] })] })
    const around = await refusal(flows.publishFlow('order2'))
    check('a branch that goes around D4 is refused too', around && JSON.stringify(around.details || around.message).includes('does not pass'), around && (around.details || around.message))

    await flows.createFlow({ key: 'checks', name: 'Checks' }, { scope: 'default' })
    await flows.putFlow('checks', { steps: [step('d1', 'end_success', { doneWhen: 'noSuchCheck' })] })
    const missing = await refusal(flows.publishFlow('checks'))
    check('a done check nobody registered is refused', missing && JSON.stringify(missing.details || missing.message).includes('noSuchCheck'))
    await flows.putFlow('checks', { steps: [step('d1', 'end_success', { doneWhen: 'notAStepCheck' })] })
    const wrong = await refusal(flows.publishFlow('checks'))
    check('...and one written for another event', wrong && JSON.stringify(wrong.details || wrong.message).includes('stepComplete'))
    const bad = await refusal(flows.putFlow('checks', { steps: [step('d1', 'end_success', { leadTime: { after: 0 } })] }))
    check('a lead time of nothing is refused on save', bad && bad.code === 'FLOW_INVALID', bad && bad.message)
  })

  console.log('\na flow in use changes only to something that could be published')
  await at(async () => {
    await flow('live', [step('d1', 'd2'), step('d2', 'end_success')])
    const running = await startCase('live')
    const bad = await refusal(flows.putFlow('live', { steps: [step('d1', 'nowhere')] }))
    check('a change publish would refuse is refused, with its reasons', bad && bad.code === 'FLOW_INVALID' && /in use/.test(bad.message) &&
      JSON.stringify(bad.details).includes('nowhere'), bad && [bad.code, bad.message])
    check('...and the flow is as it was', (await flows.getFlow('live')).steps.length === 2)
    const changed = await flows.putFlow('live', { steps: [step('d1', 'd3', { leadTime: { after: 2, unit: 'days' } }), step('d3', 'end_success')] })
    check('a good change is saved, still published', changed.status === 'published' && changed.steps[1].stepKey === 'd3' && changed.steps[0].leadTime.after === 2, changed)
    const fresh = await startCase('live')
    const freshTask = (await tasksOf(fresh.runId))[0]
    check('a new case follows it at once', freshTask && freshTask.dueAt, freshTask)
    const old = await flows.submitRun(running.runId, { values: {} }, { user: OWNER })
    check('a case already running keeps the steps it started with', old.status === 'waiting' && old.stepKey === 'd2', old)
  })

  console.log('\npeople from a rule — any one of them')
  await at(async () => {
    await flow('anyone', [step('pca', 'end_success', {
      assign: { who: [{ kind: 'role', value: 'Controller', scope: 'plant' }], mode: 'any' },
      leadTime: { after: 1, unit: 'days' } })])
    const c = await startCase('anyone')
    const list = await tasksOf(c.runId)
    check('one task for each person the host named', list.length === 2 && list.map((t) => t.assigneeName).join() === 'Rahul,Asha', list.map((t) => t.assigneeName))
    check('...each for that user, on the case', list.every((t) => t.assigneeUserId && t.caseId === c.id))
    check('the host was asked with the case and the plant', resolved.some((r) => r.ctx.case.id === c.id && r.ctx.mt.mtId2 === PUNE.mtId2 && r.rule.who[0].scope === 'plant'))
    const due = Date.parse(list[0].dueAt) - Date.parse(list[0].openedAt)
    check('the lead time made it due a day after it opened', Math.abs(due - 86400000) < 5000, list[0].dueAt)
    const view = await flows.getFlow('anyone')
    check('a step keeps its rule and lead time', view.steps[0].assign.mode === 'any' && view.steps[0].leadTime.after === 1, view.steps[0])

    const stranger = await refusal(flows.submitRun(c.runId, { values: {} }, { user: OTHER }))
    check('someone not named is refused, hearing who it is for', stranger && stranger.code === 'NOT_YOURS' && /Rahul, Asha/.test(stranger.message), stranger && stranger.message)
    const done = await flows.submitRun(c.runId, { values: {} }, { user: ASHA })
    check('one of them submits it, and it goes on', done.status === 'done', done.status)
    const after = await tasksOf(c.runId)
    check('...hers done, his withdrawn', after.filter((t) => t.status === 'done').length + after.filter((t) => t.status === 'withdrawn').length === 2 &&
      after.some((t) => t.status === 'done' && t.decidedBy === 'asha'), after.map((t) => t.status + ':' + t.decidedBy))
  })

  console.log('\nall of them, and each in turn')
  await at(async () => {
    await flow('everyone', [step('d5', 'end_success', { assign: { who: [{ kind: 'role', value: 'Controller' }], mode: 'all' } })])
    const c = await startCase('everyone')
    const first = await flows.submitRun(c.runId, { values: {} }, { user: RAHUL })
    check('the first one done: still waiting for the other', first.status === 'waiting' && first.waitingForOthers === 1, first)
    const twice = await refusal(flows.submitRun(c.runId, { values: {} }, { user: RAHUL }))
    check('...and he cannot do his part twice', twice && /already done|is for/.test(twice.message), twice && twice.message)
    const last = await flows.submitRun(c.runId, { values: {} }, { user: ASHA })
    check('the last one done: it goes on', last.status === 'done', last.status)

    await flow('inturn', [step('ap', 'end_success', { assign: { who: [{ kind: 'role', value: 'Controller' }], mode: 'inTurn' } })])
    const t = await startCase('inturn')
    const list = await tasksOf(t.runId)
    check('in turn: the first open, the second waiting', list[0].status === 'open' && list[1].status === 'queued', list.map((x) => x.status))
    const early = await refusal(flows.submitRun(t.runId, { values: {} }, { user: ASHA }))
    check('the second cannot go first', early && /not your turn/.test(early.message), early && early.message)
    await flows.submitRun(t.runId, { values: {} }, { user: RAHUL })
    const next = await tasksOf(t.runId)
    check('after the first, the second opens with its own time', next[1].status === 'open' && next[1].openedAt, next.map((x) => x.status))
    const end = await flows.submitRun(t.runId, { values: {} }, { user: ASHA })
    check('...and the second finishes it', end.status === 'done')
  })

  console.log('\nnobody fits')
  await at(async () => {
    await flow('nobody', [step('cca', 'end_success', { assign: { who: [{ kind: 'role', value: 'Nobody', scope: 'client' }] } })])
    const c = await startCase('nobody')
    const list = await tasksOf(c.runId)
    check('the task still opens, for the role', list.length === 1 && list[0].assigneeRole === 'Nobody', list)
    const alarm = await Notice.query().where({ taskId: list[0].id, event: 'nobody' }).first()
    check('...and a notice says nobody fits, for an admin', alarm && alarm.to[0].role === 'admin' && /Nobody fits/.test(alarm.info.reason), alarm)
  })

  console.log('\ndone means done')
  await at(async () => {
    await flow('done', [step('d1', 'end_success', { doneWhen: 'teamComplete' })])
    const c = await startCase('done')
    const refused = await refusal(flows.submitRun(c.runId, { values: {} }, { user: OWNER }))
    check('not finished: refused with the check\'s own words', refused && refused.code === 'STEP_NOT_DONE' && refused.status === 422 &&
      /mandatory team role/.test(refused.message) && refused.details.missing[0] === 'Team leader', refused && [refused.code, refused.message, refused.details])
    check('...the check was told the record and the case', notDone[0].recordId === 'c' + n && notDone[0].case.id === c.id && notDone[0].step === 'd1', notDone[0] && notDone[0].recordId)
    const ok = await flows.submitRun(c.runId, { values: { ok: true } }, { user: OWNER })
    check('finished: it goes on', ok.status === 'done')
  })

  console.log('\nnotices')
  await at(async () => {
    const before = await Notice.query().where({ event: 'assigned' })
    check('every task opened queued an "assigned" notice for its person', before.length >= 2 && before.some((x) => x.to[0].userId === 'rahul'), before.length)
    delivered.length = 0
    deliverMode = 'ok'
    await notices.sweep()
    const sent = await Notice.query().where({ status: 'sent' })
    check('the sweep sends them and records to whom', sent.length >= 2 && sent.every((x) => x.sentAt && Array.isArray(x.sentTo)), sent.length)
    check('...the host got the case and the step', delivered.some((d) => d.caseId && d.stepKey && d.info.title))

    await flow('mail', [step('d2', 'end_success', { assign: { who: [{ kind: 'owner' }] } })])
    const c = await startCase('mail')
    deliverMode = 'throw'
    await notices.sweep()
    const failing = await Notice.query().where({ caseId: c.id, event: 'assigned' }).first()
    check('the mail server down: kept, to try again in 5 minutes', failing.status === 'pending' && failing.attempts === 1 &&
      Math.abs(Date.parse(failing.nextAttemptAt) - Date.now() - 5 * 60000) < 10000 && /down/.test(failing.lastError), failing)
    await Notice.query().findById(failing.id).patch({ nextAttemptAt: new Date(Date.now() - 1000).toISOString() })
    deliverMode = 'held'
    await notices.sweep()
    const held = await Notice.query().findById(failing.id)
    check('mail not set up: held, the try not counted', held.status === 'held' && held.attempts === 1, held)
    await Notice.query().findById(failing.id).patch({ nextAttemptAt: new Date(Date.now() - 1000).toISOString(), attempts: 7, status: 'pending' })
    deliverMode = 'throw'
    await notices.sweep()
    const gaveUp = await Notice.query().findById(failing.id)
    const told = await Notice.query().where({ event: 'undelivered', caseId: c.id }).first()
    check('after the last try: failed, and an admin is told', gaveUp.status === 'failed' && told && told.info.forEvent === 'assigned' && told.to[0].role === 'admin', [gaveUp.status, told])
    const again = await notices.retry(failing.id)
    check('an admin can send it again', again.status === 'pending' && again.attempts === 0)
    deliverMode = 'nobody'
    await notices.sweep()
    const nobody = await Notice.query().findById(failing.id)
    check('the host finds no address: "nobody", said once more for an admin', nobody.status === 'nobody' &&
      await Notice.query().where({ event: 'nobody', caseId: c.id }).resultSize() === 1, nobody.status)
    const dup = await notices.queue({ event: 'assigned', taskId: failing.taskId, to: [{ userId: 'x' }], key: '0', mt: PUNE })
    check('the same thing twice is one notice', dup === null)
    deliverMode = 'ok'
  })

  console.log('\nreminders and escalation')
  await at(async () => {
    const plan = tasks.planNudges({ from: 'due', remind: [{ after: 1, unit: 'days' }], repeat: { every: 3, unit: 'days' },
      escalate: [{ after: 5, unit: 'days', to: { kind: 'role', value: 'Plant Head' }, cc: [{ kind: 'role', value: 'Management', scope: 'client' }] },
        { after: 2, unit: 'days', to: { kind: 'owner' } }] }, Date.parse('2026-12-01T00:00:00Z'), '2026-12-04T00:00:00Z')
    check('counted from the due date', plan.nudges.remind[0].at === '2026-12-05T00:00:00.000Z', plan.nudges.remind)
    check('...then every 3 days after it', plan.nudges.repeat.nextAt === '2026-12-08T00:00:00.000Z', plan.nudges.repeat)
    check('escalation levels in time order', plan.nudges.escalate.map((e) => e.at).join() === '2026-12-06T00:00:00.000Z,2026-12-09T00:00:00.000Z' &&
      plan.nudges.escalate[1].cc[0].value === 'Management', plan.nudges.escalate)
    check('the soonest thing first', plan.nextNudgeAt === '2026-12-05T00:00:00.000Z')

    await flow('nag', [step('d3', 'end_success', {
      assign: { who: [{ kind: 'role', value: 'Controller' }], mode: 'any' }, leadTime: { after: 1, unit: 'days' },
      reminders: { from: 'due', remind: [{ after: 1, unit: 'days', cc: [{ kind: 'owner' }] }], repeat: { every: 2, unit: 'days', times: 2 },
        escalate: [{ after: 3, unit: 'days', to: { kind: 'role', value: 'Plant Head' }, cc: [{ kind: 'role', value: 'Management', scope: 'client' }] }] } })])
    const c = await startCase('nag')
    const [rahulTask] = await tasksOf(c.runId)
    const day = 86400000
    const opened = Date.parse(rahulTask.openedAt)
    await tasks.sweepNudges(new Date(opened + 2 * day + 60000))
    let r = await Notice.query().where({ taskId: rahulTask.id, event: 'reminder' })
    check('a day past due: reminded, the owner in CC', r.length === 1 && r[0].to[0].userId === 'rahul' && r[0].cc.some((x) => x.owner && x.userId === 'owner1'), r.map((x) => [x.to, x.cc]))
    await tasks.sweepNudges(new Date(opened + 4 * day + 120000))
    r = await Notice.query().where({ taskId: rahulTask.id, event: 'reminder' })
    const esc = await Notice.query().where({ taskId: rahulTask.id, event: 'escalated' })
    check('two days later: reminded again', r.length === 2, r.length)
    check('...and escalated to the Plant Head, Management and Rahul in CC', esc.length === 1 && esc[0].to[0].role === 'Plant Head' &&
      esc[0].cc.some((x) => x.role === 'Management' && x.scope === 'client') && esc[0].cc.some((x) => x.userId === 'rahul'), esc.map((x) => [x.to, x.cc]))
    const allEsc = await Notice.query().where({ runId: c.runId, event: 'escalated' })
    check('a step for two people escalates ONCE — both of them in CC', allEsc.length === 1 &&
      allEsc[0].cc.some((x) => x.userId === 'rahul') && allEsc[0].cc.some((x) => x.userId === 'asha'), allEsc.map((x) => [x.taskId, x.cc]))
    check('...saying, by name, who it waited on', /Rahul/.test(allEsc[0].info.from) && /Asha/.test(allEsc[0].info.from), allEsc[0].info)
    const ashaTask = (await tasksOf(c.runId)).find((t) => t.assigneeUserId === 'asha')
    const ashaKept = await Task.query().findById(ashaTask.id)
    check('...and each task still takes the change: the Plant Head may answer Asha\'s too', ashaKept.alsoFor.some((a) => a.role === 'Plant Head') &&
      ashaKept.history.some((h) => h.what === 'escalated'), ashaKept.alsoFor)
    const sr = await engine.db.model('WorkflowStepRun').unscopedQuery().findById(rahulTask.stepRunId)
    const lines = (sr.log || []).filter((l) => /Also given to/.test(typeof l === 'string' ? l : l.message || ''))
    check('...said once on the step, naming who it waited on', lines.length === 1 && /Rahul, Asha|Asha, Rahul/.test(JSON.stringify(lines[0])), sr.log)
    const kept = await Task.query().findById(rahulTask.id)
    check('the Plant Head may answer it too', kept.alsoFor.some((a) => a.role === 'Plant Head'), kept.alsoFor)
    await tasks.sweepNudges(new Date(opened + 30 * day))
    await tasks.sweepNudges(new Date(opened + 60 * day))
    r = await Notice.query().where({ taskId: rahulTask.id, event: 'reminder' })
    check('repeats stop at their count — and a long gap is one reminder, not many', r.length === 3, r.length)

    await flow('quiet', [step('d6', 'end_success', { assign: { who: [{ kind: 'role', value: 'Controller' }] }, reminders: { remind: [{ after: 1, unit: 'minutes' }] } })])
    const q = await startCase('quiet')
    const [qt] = await tasksOf(q.runId)
    await tasks.sweepNudges(new Date(Date.now() + 120000))
    const pendingReminder = await Notice.query().where({ taskId: qt.id, event: 'reminder' }).first()
    await flows.submitRun(q.runId, { values: {} }, { user: RAHUL })
    await notices.sweep()
    const dropped = await Notice.query().findById(pendingReminder.id)
    check('answered before the reminder went out: dropped, nobody nagged', dropped.status === 'dropped', dropped.status)
  })
} catch (err) {
  check('no error', false, err.stack || err.message)
} finally {
  await engine.db.conn().destroy().catch(() => {})
  const admin = require('knex')({ client: 'pg', connection: { ...PG, database: 'postgres' } })
  await admin.raw(`DROP DATABASE IF EXISTS "${WF_DB}" WITH (FORCE)`).catch(() => {})
  await admin.destroy()
  const failed = results.filter((c) => !c).length
  console.log(`\n${results.length - failed}/${results.length} passed`)
  process.exit(failed ? 1 : 0)
}
