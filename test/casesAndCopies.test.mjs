// A DEFAULT FLOW FOR EVERY CLIENT, A CLIENT'S OWN COPY, AND CASES FOLLOWING
// WHICHEVER IS THEIRS — through the real engine on a real Postgres.
//
//   the default ('*') is every client's; editing it for a client copies it;
//   a draft copy does not take over; a published one does, for new cases only;
//   a plant of the client gets the client's copy; Reset to default goes back;
//   a case opens its steps on the record and its row follows the run.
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
const engine = require('../index.js')
const flows = require('../lib/flows.js')
const cases = require('../lib/cases.js')

const results = []
const check = (n, c, extra) => { results.push(c); console.log((c ? '  ok   ' : '  FAIL ') + n + (c || extra === undefined ? '' : ' — ' + JSON.stringify(extra).slice(0, 600))) }
const refusal = (p) => p.then(() => null, (e) => e)

const STAMP = Date.now()
const WF_DB = 'xeplr_wf_cases_test_' + STAMP
const S = STAMP % 100000
const A_PUNE = { mtId1: 'a' + S, mtId2: 'pune' + S }
const A_CHENNAI = { mtId1: 'a' + S, mtId2: 'chen' + S }
const B = { mtId1: 'b' + S, mtId2: 'bp' + S }
const ADMIN = { id: 'admin', roles: ['Super Admin'] }
const OWNER = { id: 'owner1', roles: ['User'] }

registerApplication('xeplr-workflow-test')
await engine.startEngine({
  db: { name: WF_DB, connection: PG, connectionName: 'workflow_cases_test',
    mts: { l1: { name: 'clientId', header: 'x-client-id' }, l2: { name: 'plantId', header: 'x-plant-id' } } }
})
const Workflow = engine.db.model('Workflow')

const KEY = 'cms-8d'
const step = (stepKey, screen, target, extra) => ({ stepKey, label: stepKey.toUpperCase(), screen, opensRecord: true, transitions: [{ when: null, target }], ...(extra || {}) })
const DEFAULT_STEPS = [step('d1', 'd1_team', 'd2'), step('d2', 'd2_problem', 'end_success')]
// The client takes D2 before D1.
const CLIENT_STEPS = [step('d2', 'd2_problem', 'd1'), step('d1', 'd1_team', 'end_success')]
const at = (ctx, fn) => runWithMt(ctx, fn)

try {
  console.log('the default, made once for every client')
  await at(A_PUNE, async () => {
    const made = await flows.createFlow({ key: KEY, name: '8D' }, { scope: 'default' })
    check('created as the default', made.scope === 'default' && made.level === 0, made)
    await flows.putFlow(KEY, { steps: DEFAULT_STEPS })
    await flows.publishFlow(KEY)
  })
  const rows = await Workflow.unscopedQuery().where({ key: KEY })
  check('stored for every tenant (\'*\'), steps too', rows.length === 1 && rows[0].mtId1 === '*' && rows[0].mtId2 === '*' &&
    (await engine.db.model('WorkflowStep').unscopedQuery().where({ workflowId: rows[0].id })).every((s) => s.mtId1 === '*' && s.mtId2 === '*'), rows)
  const defaultId = rows[0].id

  await at(B, async () => {
    const seen = await flows.getFlow(KEY)
    check('another client sees it, as the default, with its steps', seen.scope === 'default' && seen.steps.length === 2 && seen.steps[0].opensRecord === true, seen)
    const dup = await refusal(flows.createFlow({ key: KEY, name: 'mine' }))
    check('...and cannot make a second flow under the same key', dup && dup.code === 'FLOW_KEY_TAKEN', dup && dup.message)
  })

  console.log('\na case')
  let first
  await at(A_PUNE, async () => {
    const started = await cases.start({ subjectType: 'complaint', subjectId: 'c1', flowKey: KEY }, { user: OWNER })
    first = started.case
    check('starts on the default, waiting on D1', started.started && first.workflowId === defaultId && first.status === 'open' &&
      first.currentSteps.length === 1 && first.currentSteps[0].stepKey === 'd1' && first.currentSteps[0].screen === 'd1_team' && first.ownerUserId === 'owner1', first)
    // The step run's date is a `timestamp` without zone (UTC wall clock): on a
    // server east of UTC it was read hours early. Run with TZ=Asia/Kolkata.
    check('the step is current since just now, whatever the server\'s time zone', Math.abs(Date.parse(first.currentSteps[0].since) - Date.now()) < 60000, first.currentSteps[0])
    const view = await flows.getRun(first.runId)
    check('its step opens on the record (given.recordId)', view.given && view.given.recordId === 'c1', view.given)
    const again = await cases.start({ subjectType: 'complaint', subjectId: 'c1', flowKey: KEY }, { user: OWNER })
    check('starting it again finds the open one', again.started === false && again.case.id === first.id)
    const bad = await refusal(cases.start({ subjectType: 'complaint', flowKey: KEY }))
    check('a case needs its record', bad && bad.code === 'CASE_INVALID', bad && bad.message)
    const none = await refusal(cases.start({ subjectType: 'complaint', subjectId: 'c9', flowKey: 'nope' }))
    check('...and a flow that exists', none && none.code === 'FLOW_NOT_FOUND', none && none.message)
  })

  console.log('\nthe client edits it — a copy')
  await at(A_PUNE, async () => {
    const edited = await flows.putFlow(KEY, { steps: CLIENT_STEPS }, { scope: 'client' })
    check('the edit made the client\'s copy, as a draft, saying where it came from', edited.scope === 'client' && edited.status === 'draft' &&
      edited.copiedFrom && edited.copiedFrom.id === defaultId && edited.steps[0].stepKey === 'd2', edited)
    const listed = await flows.listFlows()
    check('the client\'s list shows its copy, once', listed.length === 1 && listed[0].scope === 'client' && listed[0].defaultChanged === false, listed)
    const def = await flows.getFlow(KEY, { scope: 'default' })
    check('the default is untouched', def.steps[0].stepKey === 'd1' && def.status === 'published', def.steps.map((s) => s.stepKey))

    const meanwhile = await cases.start({ subjectType: 'complaint', subjectId: 'c2', flowKey: KEY })
    check('a draft copy does not take over: a new case still follows the default', meanwhile.case.workflowId === defaultId && meanwhile.case.currentSteps[0].stepKey === 'd1', meanwhile.case)
  })
  const copy = (await Workflow.unscopedQuery().where({ key: KEY, mtId1: A_PUNE.mtId1 }))[0]
  check('the copy is the client\'s, every plant of it (mtId2 \'*\')', copy && copy.mtId2 === '*', copy)

  await at(A_PUNE, async () => {
    await flows.publishFlow(KEY)
    const after = await cases.start({ subjectType: 'complaint', subjectId: 'c3', flowKey: KEY })
    check('published, it takes over: a new case starts on D2', after.case.workflowId === copy.id && after.case.currentSteps[0].stepKey === 'd2', after.case)
    const old = await cases.get(first.id)
    check('a case already running keeps the workflow it started with', old.workflowId === defaultId && old.currentSteps[0].stepKey === 'd1', old)
  })
  await at(A_CHENNAI, async () => {
    const seen = await flows.getFlow(KEY)
    check('another plant of the same client gets the client\'s copy', seen.scope === 'client' && seen.steps[0].stepKey === 'd2', seen.scope)
  })
  await at(B, async () => {
    const theirs = await cases.start({ subjectType: 'complaint', subjectId: 'c1', flowKey: KEY })
    check('another client still follows the default — same record id, its own case', theirs.started && theirs.case.workflowId === defaultId && theirs.case.id !== first.id, theirs.case)
    check('...and sees only its own cases', (await cases.list({ flowKey: KEY })).length === 1)
  })

  console.log('\nthe case follows its run')
  await at(A_PUNE, async () => {
    await flows.submitRun(first.runId, { values: { team: 'ok' }, recordId: 'c1' }, { user: OWNER })
    let now = await cases.get(first.id)
    check('D1 done → waiting on D2', now.currentSteps.length === 1 && now.currentSteps[0].stepKey === 'd2' && now.status === 'open', now)
    const onD2 = await cases.list({ flowKey: KEY, stepKey: 'd2' })
    check('the board finds it by the step it waits on', onD2.some((c) => c.id === first.id) && !onD2.some((c) => c.subjectId === 'c2'), onD2.map((c) => c.subjectId))
    await flows.submitRun(first.runId, { values: {}, recordId: 'c1' }, { user: OWNER })
    now = await cases.get(first.id)
    check('D2 done → the case is done', now.status === 'done' && now.currentSteps.length === 0 && !!now.closedAt, now)
    const reopened = await cases.start({ subjectType: 'complaint', subjectId: 'c1', flowKey: KEY })
    check('a record whose case is done may start another', reopened.started === true && reopened.case.id !== first.id)

    const c2 = await cases.forSubject({ subjectType: 'complaint', subjectId: 'c2' })
    await engine.runner.cancelRun(c2.runId, { reason: 'duplicate', actor: 'admin' })
    check('a cancelled run cancels its case', (await cases.get(c2.id)).status === 'cancelled')
  })

  console.log('\nreset to default')
  await at(A_PUNE, async () => {
    const back = await flows.resetFlow(KEY)
    check('the client is back on the default', back.scope === 'default' && back.steps[0].stepKey === 'd1', back.scope)
    const c3 = await cases.forSubject({ subjectType: 'complaint', subjectId: 'c3' })
    const view = await flows.getRun(c3.runId)
    check('a case on the retired copy still runs it', view.status === 'waiting' && view.stepKey === 'd2', view)
    const fresh = await cases.start({ subjectType: 'complaint', subjectId: 'c4', flowKey: KEY })
    check('new cases follow the default again', fresh.case.workflowId === defaultId)
    const nothing = await refusal(flows.resetFlow(KEY))
    check('resetting the default is refused', nothing && nothing.code === 'FLOW_IS_DEFAULT', nothing && nothing.message)
    const again = await flows.putFlow(KEY, { steps: CLIENT_STEPS }, { scope: 'client' })
    check('...and the client can copy it afresh', again.scope === 'client' && again.status === 'draft')
  })

  console.log('\nscopes')
  await at(A_PUNE, async () => {
    const odd = await refusal(flows.putFlow(KEY, { steps: CLIENT_STEPS }, { scope: 'galaxy' }))
    check('an unknown scope is refused, naming the ones there are', odd && odd.code === 'FLOW_SCOPE_INVALID' && /default, client, plant/.test(odd.message), odd && odd.message)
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
