// @flags: --preserve-symlinks
//
// A schedule "since the last successful run", on a real Postgres with the real
// @xeplr/jobs (3.7+), wired as a host wires it (keepSchedule, finishJob =
// jobs.finishHandedOff, jobActions registered with jobs): the job hands the
// workflow its window and run, waits while the workflow runs, and counts the
// period as loaded only when the run succeeds. A failed run leaves it, and
// the next run gets the same start. Without finishJob the period is refused.
//
// Needs WORKFLOW_TEST_PG = '{"host":"localhost","port":5432,"user":"…","password":"…"}'.
// Scratch jobs and workflow databases are created and dropped.
import { createRequire } from 'node:module'
import { isDeepStrictEqual as same } from 'node:util'
const require = createRequire(import.meta.url)

const PG = process.env.WORKFLOW_TEST_PG ? JSON.parse(process.env.WORKFLOW_TEST_PG) : null
if (!PG) {
  console.log('  skipped — set WORKFLOW_TEST_PG to run against Postgres')
  process.exit(0)
}

const { registerApplication, runWithMt } = require('@xeplr/db')
const { generateId } = require('@xeplr/utils/lib/helpers')
const actions = require('@xeplr/actions')
const jobs = require('@xeplr/jobs')
const engine = require('../index.js')
const schedules = require('../lib/schedules.js')

const results = []
const check = (n, c, extra) => { results.push(c); console.log((c ? '  ok   ' : '  FAIL ') + n + (c || extra === undefined ? '' : ' — ' + JSON.stringify(extra).slice(0, 500))) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 8000) {
  const end = Date.now() + ms
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(40) }
  return null
}
const refusal = (p) => p.then(() => null, (e) => e)

const STAMP = Date.now()
const JOBS_DB = 'xeplr_wf_jobs_since_test_' + STAMP
const WF_DB = 'xeplr_wf_since_test_' + STAMP
const MT = { mtId1: 'c' + (STAMP % 100000), mtId2: 'w' + (STAMP % 100000) }

// The workflow's one step: records what it was given; held open until let go;
// fails when told to.
const seen = []
let gate = null
let failNext = false
registerApplication('xeplr-workflow-test')
actions.register({
  name: 'since-load',
  inputSchema: [{ name: 'from', type: 'string' }, { name: 'to', type: 'string' }, { name: 'jobRun', type: 'string' }, { name: 'job', type: 'string' }],
  execute: async (ctx) => {
    seen.push(ctx.input)
    if (gate) await gate.promise
    if (failNext) { failNext = false; throw new Error('the source went away') }
    return { loaded: true }
  }
})
schedules.jobActions.forEach((a) => jobs.registerAction(a))
function hold() { let release; const promise = new Promise((r) => { release = r }); gate = { promise, release } }

const jobsConn = await jobs.init({ database: JOBS_DB, connection: PG, connectionName: 'jobs_wf_since_test', defaultActions: false })
await jobsConn.migrate.latest({ directory: require('node:path').dirname(require.resolve('@xeplr/jobs')) + '/migrations' })
await engine.startEngine({
  db: {
    name: WF_DB, connection: PG, connectionName: 'workflow_since_test',
    mts: { l1: { name: 'companyId', header: 'x-company-id' }, l2: { name: 'workspaceId', header: 'x-workspace-id' } }
  },
  keepSchedule: jobs.keepSchedule
})
const { Job, JobOccurrence } = jobs.boundModels()
const Workflow = engine.db.model('Workflow')
const Step = engine.db.model('WorkflowStep')
const Run = engine.db.model('WorkflowRun')
const SINCE = { kind: 'schedule', cron: '0 6 * * *', period: 'since-last-success' }

try {
  await runWithMt(MT, async () => {
    console.log('without a way to tell the job how a run ends')
    const noFinish = await refusal(Workflow.query().insert({ id: generateId(), name: 'no finisher', kind: 'workflow', status: 'published', trigger: SINCE }))
    check('"since the last successful run" is refused on save, saying what is missing', noFinish && noFinish.status === 400 && /finishJob/.test(noFinish.message), noFinish && noFinish.message)
    engine.jobs.setJobFinisher(jobs.finishHandedOff)

    console.log('\nsaved: its job is incremental')
    const w = await Workflow.query().insert({ id: generateId(), name: 'Daily load', kind: 'workflow', status: 'published', trigger: SINCE })
    await Step.query().insert({
      id: generateId(), workflowId: w.id, kind: 'auto', onError: 'stop', position: 0, stepKey: 'load', name: 'Load', actionName: 'since-load',
      values: { from: '{trigger.window.from}', to: '{trigger.window.to}', jobRun: '{trigger.job.occurrenceId}', job: '{trigger.job.jobId}' },
      transitions: [{ condition: null, mode: 'single', target: 'end_success' }]
    })
    const job = await until(() => Job.query().findById(w.id))
    check('its job hands each run the window since the last success', job && job.incrementalMode === 'period' && job.actionName === 'workflow-scheduled', job)
    check('specFor says so', schedules.specFor(w).incremental === 'period' && schedules.specFor({ ...w, trigger: { ...SINCE, period: 'previous-day' } }).incremental === null)
    await jobsConn('jobs').where({ id: w.id }).update({ coveredTo: '2026-12-01T00:00:00.000Z' })

    console.log('\na run: the job waits while the workflow runs')
    hold()
    const first = await jobs.trigger(w.id, {})
    const occ = await until(async () => { const o = await JobOccurrence.query().findById(first.occurrenceId); return o && o.status === 'waiting' ? o : null })
    check('the job\'s run is waiting, handed to the workflow', occ && occ.handOff && occ.handOff.by === 'workflow', occ)
    await until(() => seen.length === 1)
    check('the workflow got the job\'s window, from where the last success stopped', seen[0] && seen[0].from === '2026-12-01T00:00:00.000Z' && seen[0].to === occ.input.window.to, seen[0])
    check('...and the job\'s run, as {trigger.job.*}', seen[0] && seen[0].jobRun === first.occurrenceId && seen[0].job === w.id, seen[0])
    const busy = await Job.query().findById(w.id)
    check('the job stays locked and nothing counts as loaded yet', busy.running === true && new Date(busy.coveredTo).toISOString() === '2026-12-01T00:00:00.000Z', busy)
    gate.release(); gate = null
    const done = await until(async () => { const o = await JobOccurrence.query().findById(first.occurrenceId); return o && o.status === 'success' ? o : null })
    const run1 = (await Run.query().where({ workflowId: w.id }))[0]
    check('the workflow ended, and told the job: its run succeeded, naming the workflow run', done && done.output.finished.runId === run1.id && run1.status === 'success', done && done.output)
    const after1 = await until(async () => { const j = await Job.query().findById(w.id); return j && !j.running ? j : null })
    check('...and the period counts as loaded now', after1 && new Date(after1.coveredTo).toISOString() === seen[0].to, after1)
    check('the run carries the job in its trigger', same(Object.keys(run1.triggerData.job).sort(), ['jobId', 'occurrenceId', 'reportsBack', 'triggeredBy']) && run1.triggerData.job.triggeredBy === 'manual', run1.triggerData.job)

    console.log('\na failed run leaves the period to load again')
    failNext = true
    const second = await jobs.trigger(w.id, {})
    const failed = await until(async () => { const o = await JobOccurrence.query().findById(second.occurrenceId); return o && o.status === 'failed' ? o : null })
    check('the workflow failed, so the job\'s run failed', Boolean(failed), failed)
    const after2 = await until(async () => { const j = await Job.query().findById(w.id); return j && !j.running ? j : null })
    check('...and the period was not counted', after2 && new Date(after2.coveredTo).toISOString() === seen[0].to, after2)
    const third = await jobs.trigger(w.id, {})
    await until(async () => { const o = await JobOccurrence.query().findById(third.occurrenceId); return o && o.status === 'success' })
    check('the next run starts from the same place', seen[2] && seen[2].from === seen[1].from && seen[1].from === seen[0].to, seen.map((s) => s.from))

    console.log('\na job that hands no window')
    await jobsConn('jobs').where({ id: w.id }).update({ incrementalMode: null })
    const fourth = await jobs.trigger(w.id, {})
    const noWindow = await until(async () => { const o = await JobOccurrence.query().findById(fourth.occurrenceId); return o && o.status === 'failed' ? o : null })
    check('is refused, saying to save the workflow again', noWindow && /Save the workflow again/.test(noWindow.error.message), noWindow && noWindow.error)

    console.log('\nanother period: no window from the job')
    await Workflow.query().findById(w.id).patch({ trigger: { ...SINCE, period: 'previous-day' } })
    check('its job is no longer incremental', (await Job.query().findById(w.id)).incrementalMode === null)
  })

  console.log('\nrun ended, nobody to tell')
  check('a run no job waits for tells nobody', (await engine.jobs.runEnded('no-such-run', 'success')) === null)
  engine.jobs.setJobFinisher(async () => { throw new Error('jobs is down') })
  const lost = await runWithMt(MT, async () => {
    const r = await Run.query().first()
    await Run.query().findById(r.id).patch({ triggerData: { ...r.triggerData, job: { occurrenceId: 'x', reportsBack: true } } })
    return engine.jobs.runEnded(r.id, 'failed')
  })
  check('a report that fails is logged, not thrown (the job times the run out)', lost === null)
} catch (err) {
  check('no error', false, err.stack || err.message)
} finally {
  jobs.stopScheduler()
  await sleep(200)
  await jobsConn.destroy().catch(() => {})
  await engine.db.conn().destroy().catch(() => {})
  const admin = require('knex')({ client: 'pg', connection: { ...PG, database: 'postgres' } })
  await admin.raw(`DROP DATABASE IF EXISTS "${JOBS_DB}" WITH (FORCE)`).catch(() => {})
  await admin.raw(`DROP DATABASE IF EXISTS "${WF_DB}" WITH (FORCE)`).catch(() => {})
  await admin.destroy()
  const failedCount = results.filter((c) => !c).length
  console.log(`\n${results.length - failedCount}/${results.length} passed`)
  process.exit(failedCount ? 1 : 0)
}
