// BUTTONS ON A CASE'S STEPS — Approve, Send back with a note, an arrow back.
//
// (Harness as casePeople.test.mjs.) PEOPLE ON A CASE'S STEPS, WHEN A STEP IS DONE, AND NOTICES THAT ARE NEVER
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
const WF_DB = 'xeplr_wf_buttons_test_' + STAMP
const S = STAMP % 100000
const PUNE = { mtId1: 'a' + S, mtId2: 'pune' + S }
const at = (fn) => runWithMt(PUNE, fn)

const OWNER = { id: 'owner1', roles: ['User'], email: 'owner@x.test' }
const RAHUL = { id: 'rahul', roles: ['Controller'], email: 'rahul@x.test', name: 'Rahul' }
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
  db: { name: WF_DB, connection: PG, connectionName: 'workflow_buttons_test',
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


const step = (stepKey, target, extra) => ({ stepKey, label: stepKey.toUpperCase(), screen: stepKey + '_screen', opensRecord: true,
  transitions: [{ when: null, target }], ...(extra || {}) })
let n = 0
const startCase = async (key) => (await cases.start({ subjectType: 'complaint', subjectId: 'c' + (++n), flowKey: key }, { user: OWNER })).case
const tasksOf = (runId) => Task.query().where({ runId }).orderBy('recordCreatedDate').orderBy('position')
const flow = async (key, steps) => {
  await flows.createFlow({ key, name: key }, { scope: 'default' })
  await flows.putFlow(key, { steps })
  return flows.publishFlow(key)
}
const BUTTONS = [{ key: 'approve', label: 'Approve', tone: 'success' }, { key: 'send_back', label: 'Send back', note: 'required' },
  { key: 'reject', label: 'Reject', tone: 'danger', note: 'optional' }]
const approval = (extra) => ({ stepKey: 'pca', label: 'PCA', screen: 'pca_screen', opensRecord: true, needs: ['d5'],
  assign: { who: [{ kind: 'role', value: 'Controller' }], mode: 'any' }, buttons: BUTTONS,
  transitions: [
    { when: { field: 'action', op: '=', value: 'send_back' }, target: 'd5' },
    { when: { field: 'action', op: '=', value: 'reject' }, target: 'end_failed' },
    { when: null, target: 'end_success' }], ...(extra || {}) })

try {
  console.log('what saving checks')
  await at(async () => {
    await flows.createFlow({ key: 'bad', name: 'Bad' }, { scope: 'default' })
    const key = await refusal(flows.putFlow('bad', { steps: [step('d1', 'end_success', { buttons: [{ key: 'Send back' }] })] }))
    check('a button key with a space is refused', key && key.code === 'FLOW_INVALID' && /usable button key/.test(key.message), key && key.message)
    const two = await refusal(flows.putFlow('bad', { steps: [step('d1', 'end_success', { buttons: 'ok, ok' })] }))
    check('two buttons with one key are refused', two && /share the key/.test(two.message), two && two.message)
    const note = await refusal(flows.putFlow('bad', { steps: [step('d1', 'end_success', { buttons: [{ key: 'ok', note: 'always' }] })] }))
    check('a note that is neither required nor optional is refused', note && /required" or "optional/.test(note.message), note && note.message)
    const shape = await refusal(flows.putFlow('bad', { steps: [step('d1', 'end_success', { buttons: { key: 'ok' } })] }))
    check('buttons that are not a list are refused', shape && /is a list/.test(shape.message), shape && shape.message)
    const plain = await flows.putFlow('bad', { steps: [step('d1', 'end_success', { buttons: 'approve, reject' })] })
    check('the "Approve, Reject" form is kept as buttons', JSON.stringify(plain.steps[0].buttons) === '[{"key":"approve","label":"approve"},{"key":"reject","label":"reject"}]', plain.steps[0].buttons)
    const none = await flows.putFlow('bad', { steps: [step('d1', 'end_success')] })
    check('a step without buttons says so with an empty list', Array.isArray(none.steps[0].buttons) && none.steps[0].buttons.length === 0, none.steps[0])
  })

  console.log('\nan approval that sends back, with a note')
  await at(async () => {
    const pub = await flow('closing', [step('d5', 'pca', { assign: { who: [{ kind: 'owner' }] } }), approval()])
    check('an arrow back to an earlier step publishes', pub && pub.status === 'published', pub)
    const view = await flows.getFlow('closing')
    check('the step keeps its buttons, tones and notes', JSON.stringify(view.steps[1].buttons) === JSON.stringify(BUTTONS), view.steps[1].buttons)

    const c = await startCase('closing')
    await flows.submitRun(c.runId, { values: { actions: 'done' } }, { user: OWNER })
    let run = await flows.getRun(c.runId)
    check('at the approval, the run shows its buttons with their notes', run.stepKey === 'pca' && run.buttons.length === 3 && run.buttons[1].note === 'required', run.buttons)

    const noAction = await refusal(flows.submitRun(c.runId, { values: {} }, { user: RAHUL }))
    check('no button pressed is refused', noAction && noAction.code === 'ACTION_REQUIRED', noAction && noAction.code)
    const noNote = await refusal(flows.submitRun(c.runId, { values: {}, action: 'send_back', note: '   ' }, { user: RAHUL }))
    check('Send back without a note is refused, saying why', noNote && noNote.code === 'NOTE_REQUIRED' && noNote.status === 400 && /Send back/.test(noNote.message), noNote && [noNote.code, noNote.message])
    const long = await refusal(flows.submitRun(c.runId, { values: {}, action: 'send_back', note: 'x'.repeat(2001) }, { user: RAHUL }))
    check('a note over 2000 characters is refused', long && long.code === 'NOTE_TOO_LONG', long && long.code)

    const back = await flows.submitRun(c.runId, { values: {}, action: 'send_back', note: 'The actions do not cover the outflow cause.' }, { user: RAHUL })
    check('with a note it goes back to D5', back.status === 'waiting' && back.stepKey === 'd5', back)
    const list = await tasksOf(c.runId)
    const his = list.filter((t) => t.stepKey === 'pca' && t.assigneeUserId === 'rahul')[0]
    check('his task is done, the button as its decision and the note as its comment',
      his.status === 'done' && his.decision === 'send_back' && his.comment === 'The actions do not cover the outflow cause.', his)
    check('...and its history says so', (his.history || []).some((h) => h.event === 'answered' && h.note && h.action === 'send_back'), his.history)
    check('nobody\'s task on the approval is left open', list.filter((t) => t.stepKey === 'pca').every((t) => t.status === 'done' || t.status === 'withdrawn'), list.map((t) => t.stepKey + ':' + t.status))
    const d5 = list.filter((t) => t.stepKey === 'd5')
    check('D5 opens again, a fresh task for the owner', d5.length === 2 && d5[0].status === 'done' && d5[1].status === 'open' && d5[1].assigneeUserId === 'owner1', d5.map((t) => t.status))
    const sr = await engine.db.model('WorkflowStepRun').query().where({ runId: c.runId, stepKey: 'pca' }).first()
    check('the approval\'s answer holds the button, the note and who said it', sr.output.action === 'send_back' && sr.output.note && sr.output.noteBy === 'Rahul', sr.output)

    await new Promise((r) => setTimeout(r, 200))
    const told = await Notice.query().where({ taskId: d5[1].id, event: 'assigned' }).first()
    check('the owner hears it with the note and who sent it back', told && told.info.note === 'The actions do not cover the outflow cause.' &&
      told.info.from === 'Rahul' && told.info.action === 'send_back' && told.info.fromStep === 'pca', told && told.info)
    const first = await Notice.query().where({ taskId: d5[0].id, event: 'assigned' }).first()
    check('...the first time it opened, no note', first && !first.info.note, first && first.info)

    await flows.submitRun(c.runId, { values: { actions: 'more' } }, { user: OWNER })
    const again = (await tasksOf(c.runId)).filter((t) => t.stepKey === 'pca' && t.status === 'open')
    check('the approval opens again with fresh tasks', again.length === 2, again.length)
    const done = await flows.submitRun(c.runId, { values: {}, action: 'approve' }, { user: ASHA })
    check('Approve, no note needed, and it is done', done.status === 'done', done.status)
    const hers = (await tasksOf(c.runId)).filter((t) => t.stepKey === 'pca' && t.assigneeUserId === 'asha' && t.status === 'done').pop()
    check('...her task decided approve, no comment', hers && hers.decision === 'approve' && !hers.comment, hers)
  })

  console.log('\nan optional note')
  await at(async () => {
    await flow('rejecting', [step('d5', 'pca', { assign: { who: [{ kind: 'owner' }] } }), approval()])
    const c = await startCase('rejecting')
    await flows.submitRun(c.runId, { values: {} }, { user: OWNER })
    const [mine] = (await tasksOf(c.runId)).filter((t) => t.stepKey === 'pca' && t.assigneeUserId === 'rahul')
    const viaInbox = await refusal(tasks.answer(mine.id, { values: {}, action: 'send_back' }, RAHUL))
    check('answered from the inbox, a note is still needed', viaInbox && viaInbox.code === 'NOTE_REQUIRED', viaInbox && viaInbox.code)
    const r = await flows.submitRun(c.runId, { values: {}, action: 'reject' }, { user: RAHUL })
    check('Reject goes on without a note when it is optional', r.status === 'failed' || r.status === 'done', r.status)
    const sr = await engine.db.model('WorkflowStepRun').query().where({ runId: c.runId, stepKey: 'pca' }).first()
    check('...and no note is recorded', sr.output.action === 'reject' && sr.output.note === undefined, sr.output)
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
