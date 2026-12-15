// A RECORD SENT FOR SOMEONE'S OK — a shipped approval flow, the people asked
// named by the case, the answer written back, the outcome on the case, and
// the person who sent it taking it back. Through the real engine on a real
// Postgres, the way an app many companies sign up to uses it (ArchFlow: a
// task's drawings sent to the client):
//
//   keepWorkflow({ …, everyTenant: true }) — one flow every company runs;
//   approvers: "{params.approvers}" — who is asked comes from the case;
//   a last step is the app's own function (registered with no event);
//   cases.get / forSubject carry the outcome (decision, answers);
//   cases.withdraw — only its owner (or an admin), with a reason; its tasks
//   are withdrawn and the record can start a new case.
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
const cases = require('../lib/cases.js')

const results = []
const check = (n, c, extra) => { results.push(c); console.log((c ? '  ok   ' : '  FAIL ') + n + (c || extra === undefined ? '' : ' — ' + JSON.stringify(extra).slice(0, 700))) }
const refusal = (p) => p.then(() => null, (e) => e)

const STAMP = Date.now()
const WF_DB = 'xeplr_wf_case_ok_test_' + STAMP
const S = STAMP % 100000
const STUDIO_A = { mtId1: 'sa' + S }
const STUDIO_B = { mtId1: 'sb' + S }

registerApplication('xeplr-workflow-test')
// The app's own function: the answer written back onto its record.
const wroteBack = []
actions.register({
  name: 'af-record-answer',
  inputSchema: [{ name: 'taskId', type: 'string' }, { name: 'decision', type: 'string' }],
  execute: async (ctx) => { wroteBack.push({ taskId: ctx.input.taskId, decision: ctx.input.decision }); return { ok: true } }
})
const told = []
await engine.startEngine({
  db: { name: WF_DB, connection: PG, connectionName: 'workflow_case_ok_test', mts: { l1: { name: 'companyId', header: 'x-company-id' } } },
  onTask: (event, task) => { told.push({ event, email: task.assigneeEmail, title: task.title }) }
})
const Task = engine.db.model('WorkflowTask')

const ARCHITECT = { id: 'u_asha', email: 'asha@studio.in', roles: ['Creator'] }
const OTHER = { id: 'u_ravi', email: 'ravi@studio.in', roles: ['Creator'] }
const CLIENT = { id: 'u_mehra', email: 'mehra@client.in', roles: ['Client'] }
const WIFE = { id: 'u_mrs', email: 'mrs.mehra@client.in', roles: ['Client'] }

const FLOW = {
  key: 'af-approve-task-version',
  name: 'Approve a task version',
  steps: [
    { stepKey: 'ok', actionName: 'approval', values: { approvers: '{params.approvers}', need: 'any', title: '{params.title}' },
      transitions: [{ when: null, mode: 'single', target: 'record' }] },
    { stepKey: 'record', actionName: 'af-record-answer', values: { taskId: '{case.subjectId}', decision: '{steps.ok.output.decision}' },
      transitions: [{ when: null, mode: 'single', target: 'end_success' }] }
  ]
}
const open = (runId) => Task.query().where({ runId }).whereIn('status', ['open', 'claimed'])

try {
  console.log('one flow, kept for every company')
  const k1 = await engine.keepWorkflow(FLOW, { everyTenant: true })
  check('made, published, with \'*\' in its tenant column — the default', k1.changed && k1.workflow.status === 'published' && k1.workflow.mtId1 === '*', k1.workflow)
  const steps = await engine.db.model('WorkflowStep').unscopedQuery().where({ workflowId: k1.workflow.id })
  check('its steps are every company\'s too', steps.length === 2 && steps.every((s) => s.mtId1 === '*'), steps.map((s) => s.mtId1))
  const k2 = await engine.keepWorkflow(FLOW, { everyTenant: true })
  check('kept again at the next start: unchanged, the same row', !k2.changed && k2.workflow.id === k1.workflow.id)

  console.log('\nsent for the client\'s OK: who is asked comes from the case')
  let first
  await runWithMt(STUDIO_A, async () => {
    const started = await cases.start({ subjectType: 'task', subjectId: 't1', flowKey: FLOW.key,
      params: { approvers: ['mehra@client.in', 'mrs.mehra@client.in'], title: 'Ground-floor layout, version 2' } }, { user: ARCHITECT })
    first = started.case
    check('a studio\'s case runs the default flow', started.started && first.workflowId === k1.workflow.id && first.status === 'open', first)
    const asked = await open(first.runId)
    check('one task for each person the case names, by email', asked.length === 2 && asked.map((t) => t.assigneeEmail).sort().join() === 'mehra@client.in,mrs.mehra@client.in', asked.map((t) => t.assigneeEmail))
    check('...titled from the case', asked.every((t) => t.title === 'Ground-floor layout, version 2'), asked.map((t) => t.title))
    check('the app is told of each, to email them', told.filter((x) => x.event === 'created').length === 2, told)
    check('the case waits on the approval', first.currentSteps.length === 1 && first.currentSteps[0].stepKey === 'ok' && first.outcome === undefined, first.currentSteps)
    const whileOpen = await cases.get(first.id)
    check('an open case has no outcome yet', whileOpen.outcome === null, whileOpen.outcome)
  })
  await runWithMt(STUDIO_B, async () => {
    check('another studio does not see it', (await cases.forSubject({ subjectType: 'task', subjectId: 't1' })) === null)
  })

  await runWithMt(STUDIO_A, async () => {
    const mine = (await engine.tasks.listMine(CLIENT)).tasks
    check('the client finds it in their inbox', mine.length === 1 && mine[0].runId === first.runId, mine)
    check('the task says which record it is about, so the app can open it', mine[0].subject && mine[0].subject.type === 'task' && mine[0].subject.id === 't1' && mine[0].subject.caseId === first.id, mine[0].subject)
    const noReason = await refusal(engine.tasks.answer(mine[0].id, { decision: 'rejected' }, CLIENT))
    check('a reject without a reason is refused', noReason && noReason.code === 'REASON_REQUIRED', noReason && noReason.message)
    await engine.tasks.answer(mine[0].id, { decision: 'approved', comment: 'Looks good' }, CLIENT)
    const done = await cases.forSubject({ subjectType: 'task', subjectId: 't1' })
    check('any one of them is enough: the case is done', done.status === 'done' && done.currentSteps.length === 0, done)
    check('the app\'s own step wrote the answer back onto the task', wroteBack.length === 1 && wroteBack[0].taskId === 't1' && wroteBack[0].decision === 'approved', wroteBack)
    check('the case carries its outcome: approved, by whom, with their comment',
      done.outcome && done.outcome.decision === 'approved' && done.outcome.answers.length === 1 &&
      done.outcome.answers[0].decision === 'approved' && done.outcome.answers[0].comment === 'Looks good', done.outcome)
    check('the other person\'s task is withdrawn, out of their inbox', (await engine.tasks.listMine(WIFE)).total === 0)
  })

  console.log('\ntaken back by the person who sent it')
  await runWithMt(STUDIO_A, async () => {
    const v2 = (await cases.start({ subjectType: 'task', subjectId: 't2', flowKey: FLOW.key, params: { approvers: 'mehra@client.in', title: 'Elevation, version 2' } }, { user: ARCHITECT })).case
    let err = await refusal(cases.withdraw(v2.id, { reason: 'Version 3 replaces it' }, { user: OTHER }))
    check('someone else cannot withdraw it', err && err.status === 403 && err.code === 'NOT_YOURS', err && err.message)
    err = await refusal(cases.withdraw(v2.id, { reason: '  ' }, { user: ARCHITECT }))
    check('...nor without a reason', err && err.code === 'REASON_REQUIRED', err && err.message)
    const back = await cases.withdraw(v2.id, { reason: 'Version 3 replaces it' }, { user: ARCHITECT })
    check('its owner can: the case is cancelled', back.status === 'cancelled' && back.closedAt, back)
    check('...saying why, by whom, and that it was withdrawn',
      back.outcome && back.outcome.stopped && back.outcome.stopped.reason === 'Version 3 replaces it' && back.outcome.stopped.by === 'u_asha' && back.outcome.stopped.withdrawn === true, back.outcome)
    check('its task is withdrawn: out of the client\'s inbox', (await open(v2.runId)).length === 0 && !(await engine.tasks.listMine(CLIENT)).tasks.some((t) => t.runId === v2.runId))
    err = await refusal(cases.withdraw(v2.id, { reason: 'again' }, { user: ARCHITECT }))
    check('a case already over cannot be withdrawn again (409)', err && err.status === 409 && err.code === 'CASE_CLOSED', err && err.message)
    const v3 = await cases.start({ subjectType: 'task', subjectId: 't2', flowKey: FLOW.key, params: { approvers: 'mehra@client.in', title: 'Elevation, version 3' } }, { user: ARCHITECT })
    check('the record starts a new case at once', v3.started && v3.case.id !== v2.id && v3.case.status === 'open', v3)
    check('no write-back for the withdrawn one', wroteBack.length === 1)
    const byAdmin = await cases.withdraw(v3.case.id, { reason: 'Project on hold' }, { user: OTHER, admin: true })
    check('an admin may withdraw anyone\'s', byAdmin.status === 'cancelled' && byAdmin.outcome.stopped.by === 'u_ravi')

    const v4 = (await cases.start({ subjectType: 'task', subjectId: 't3', flowKey: FLOW.key, params: { approvers: 'mehra@client.in', title: 'Kitchen' } }, { user: ARCHITECT })).case
    const t = (await engine.tasks.listMine(CLIENT)).tasks.find((x) => x.runId === v4.runId)
    await engine.tasks.answer(t.id, { decision: 'rejected', comment: 'Make the island smaller' }, CLIENT)
    const no = await cases.get(v4.id)
    check('a reject: the case is done, its outcome rejected with the reason', no.status === 'done' && no.outcome.decision === 'rejected' && no.outcome.answers[0].comment === 'Make the island smaller', no.outcome)
    check('...and written back as rejected', wroteBack[1] && wroteBack[1].taskId === 't3' && wroteBack[1].decision === 'rejected', wroteBack)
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
