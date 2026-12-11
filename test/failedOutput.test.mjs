// A STEP THAT FAILS KEEPS WHAT IT DID. An action may fail after part of its
// work (slack-send: two lines, one posted, one refused) and say so in
// err.output; @xeplr/actions' runAction hands that on, and the step's record
// keeps it beside the error — so a screen listing runs can say which part
// failed, not only that something did. Through the real engine on a real
// Postgres.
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
const { generateId } = require('@xeplr/utils/lib/helpers')
const actions = require('@xeplr/actions')
const engine = require('../index.js')

const results = []
const check = (n, c, extra) => { results.push(c); console.log((c ? '  ok   ' : '  FAIL ') + n + (c || extra === undefined ? '' : ' — ' + JSON.stringify(extra).slice(0, 600))) }

const STAMP = Date.now()
const WF_DB = 'xeplr_wf_failed_output_test_' + STAMP
const MT = { mtId1: 'c' + (STAMP % 100000), mtId2: 'w' + (STAMP % 100000) }

registerApplication('xeplr-workflow-test')
actions.register({ name: 'fo-partly', inputSchema: [],
  execute: async () => {
    const err = new Error('Line 2: refused')
    err.code = 'PARTLY'
    err.output = { sent: 1, failed: 1, lines: [{ line: 1, ok: true }, { line: 2, ok: false, error: 'refused' }] }
    throw err
  } })
actions.register({ name: 'fo-plain', inputSchema: [], execute: async () => { throw new Error('just no') } })

await engine.startEngine({
  db: { name: WF_DB, connection: PG, connectionName: 'workflow_failed_output_test',
    mts: { l1: { name: 'companyId', header: 'x-company-id' }, l2: { name: 'workspaceId', header: 'x-workspace-id' } } }
})
const Workflow = engine.db.model('Workflow')
const Step = engine.db.model('WorkflowStep')
const Run = engine.db.model('WorkflowRun')
const StepRun = engine.db.model('WorkflowStepRun')
async function oneStep(name, actionName) {
  const w = await Workflow.query().insert({ id: generateId(), name, kind: 'workflow', status: 'published' })
  await Step.query().insert({ id: generateId(), workflowId: w.id, kind: 'auto', onError: 'stop', position: 0, stepKey: 'do', name: 'Do', actionName })
  return w
}

try {
  await runWithMt(MT, async () => {
    const r = await engine.runner.startRun((await oneStep('Partly', 'fo-partly')).id, {})
    check('the run fails', (await Run.query().findById(r.id)).status === 'failed')
    const kept = await StepRun.query().where({ runId: r.id, stepKey: 'do' }).first()
    check('...the step keeps its error', kept.status === 'failed' && kept.error && kept.error.message === 'Line 2: refused', kept.error)
    check('...and what it did before failing', kept.output && kept.output.sent === 1 && kept.output.lines[1].error === 'refused', kept.output)

    const p = await engine.runner.startRun((await oneStep('Plain', 'fo-plain')).id, {})
    const plain = await StepRun.query().where({ runId: p.id, stepKey: 'do' }).first()
    check('a step that failed with nothing to say has no output', plain.status === 'failed' && plain.output === null, plain.output)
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
