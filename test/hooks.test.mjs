// Hooks on a real Postgres: another system posts to an address and a run
// starts — a workflow's own address (trigger kind 'hook', its id minted once
// and kept), and a host's addresses (registerHookSource: one workflow, many
// addresses, each with its own secret and data). Refusals by status. And
// keepWorkflow: a workflow the host ships in code, kept as described.
//
// Needs WORKFLOW_TEST_PG = '{"host":"localhost","port":5432,"user":"…","password":"…"}'.
// A scratch workflow database is created and dropped.
import { createRequire } from 'node:module'
import { isDeepStrictEqual as same } from 'node:util'
const require = createRequire(import.meta.url)

const PG = process.env.WORKFLOW_TEST_PG ? JSON.parse(process.env.WORKFLOW_TEST_PG) : null
if (!PG) {
  console.log('  skipped — set WORKFLOW_TEST_PG to run against Postgres')
  process.exit(0)
}

const { registerApplication } = require('@xeplr/db')
const { generateId } = require('@xeplr/utils/lib/helpers')
const actions = require('@xeplr/actions')
const engine = require('../index.js')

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
const WF_DB = 'xeplr_wf_hooks_test_' + STAMP
const got = []

registerApplication('xeplr-workflow-test')
actions.register({
  name: 'wf-hook-echo',
  inputSchema: [{ name: 'body', type: 'object' }, { name: 'data', type: 'object' }, { name: 'mt', type: 'object' }, { name: 'label', type: 'string' }],
  execute: async (ctx) => { got.push(ctx.input); return { ok: true } }
})

await engine.startEngine({ db: { name: WF_DB, connection: PG, connectionName: 'workflow_hooks_test' }, tenantTables: false })
const Workflow = engine.db.model('Workflow')
const Step = engine.db.model('WorkflowStep')
const Run = engine.db.model('WorkflowRun')
const finished = (runId) => until(async () => { const r = await Run.query().findById(runId); return r && (r.status === 'success' || r.status === 'failed') ? r : null })
const echo = (label) => [{ stepKey: 'echo', actionName: 'wf-hook-echo', values: { body: '{trigger.body}', data: '{trigger.data}', mt: '{trigger.mt}', label }, transitions: [{ condition: null, mode: 'single', target: 'end_success' }] }]

try {
  console.log('a workflow\'s own address')
  const own = await Workflow.query().insert({ id: generateId(), name: 'Own hook', kind: 'workflow', status: 'published', trigger: { kind: 'hook', secret: ' s3cret ' } })
  await Step.query().insert({ id: generateId(), workflowId: own.id, kind: 'auto', onError: 'stop', position: 0, ...echo('own')[0] })
  const hookId = own.trigger.hookId
  check('the id is minted when the trigger is saved: long and URL-safe', /^[A-Za-z0-9_-]{24}$/.test(hookId), own.trigger)
  check('the secret is kept trimmed', own.trigger.secret === 's3cret')
  const saved = await Workflow.query().patchAndFetchById(own.id, { trigger: { ...own.trigger, secret: 's3cret' } })
  check('saving again keeps the address', saved.trigger.hookId === hookId, saved.trigger)

  const r1 = await engine.receiveHook(hookId, { order: 42, status: 'Delivered' }, { 'x-hook-secret': 's3cret' })
  check('a call starts a run of its workflow', r1.workflowId === own.id && Boolean(r1.runId), r1)
  const run1 = await finished(r1.runId)
  check('the run finishes', run1 && run1.status === 'success', run1 && run1.status)
  check('steps read what was posted as {trigger.body}', same(got[0] && got[0].body, { order: 42, status: 'Delivered' }), got[0])

  const bad = [
    ['an unknown address', () => engine.receiveHook('A'.repeat(24), {}, {}), 404],
    ['a malformed address', () => engine.receiveHook('../etc', {}, {}), 404],
    ['no secret', () => engine.receiveHook(hookId, { a: 1 }, {}), 403],
    ['the wrong secret', () => engine.receiveHook(hookId, { a: 1 }, { 'x-hook-secret': 'nope' }), 403],
    ['not an object', () => engine.receiveHook(hookId, [1, 2], { 'x-hook-secret': 's3cret' }), 400]
  ]
  for (const [name, call, status] of bad) {
    const err = await refusal(call())
    check('refused: ' + name + ' (' + status + ')', err && err.status === status, err && { status: err.status, message: err.message })
  }
  await Workflow.query().patchAndFetchById(own.id, { status: 'draft' })
  let err = await refusal(engine.receiveHook(hookId, { a: 1 }, { 'x-hook-secret': 's3cret' }))
  check('a draft starts nothing (409)', err && err.status === 409 && /not published/.test(err.message), err && err.message)
  await Workflow.query().patchAndFetchById(own.id, { status: 'published', trigger: { ...saved.trigger, enabled: false } })
  err = await refusal(engine.receiveHook(hookId, { a: 1 }, { 'x-hook-secret': 's3cret' }))
  check('a trigger switched off refuses (403)', err && err.status === 403, err && err.message)

  console.log('\nkeepWorkflow: a workflow the host ships')
  const def = { key: 'notify', name: 'Notify', trigger: { kind: 'hook' }, steps: echo('kept') }
  const k1 = await engine.keepWorkflow(def)
  check('made and published the first time', k1.changed && k1.workflow.status === 'published' && k1.workflow.key === 'notify', k1.workflow)
  const k2 = await engine.keepWorkflow(def)
  check('the same description changes nothing (keys in any order)', !k2.changed && k2.workflow.id === k1.workflow.id)
  check('its minted hook id is kept across starts', k2.workflow.trigger.hookId === k1.workflow.trigger.hookId)
  const k3 = await engine.keepWorkflow({ ...def, steps: echo('kept v2') })
  const steps3 = await Step.query().where({ workflowId: k1.workflow.id })
  check('a new description is applied to the same workflow', k3.changed && k3.workflow.id === k1.workflow.id && steps3.length === 1 && steps3[0].values.label === 'kept v2', steps3.map((s) => s.values))
  await Workflow.query().patchAndFetchById(k1.workflow.id, { status: 'draft' })
  check('an edit made some other way does not survive a start', (await engine.keepWorkflow({ ...def, steps: echo('kept v2') })).workflow.status === 'published')
  err = await refusal(engine.keepWorkflow({ key: 'x', name: 'X', steps: [] }))
  check('a workflow with no steps is refused', err && /has no steps/.test(err.message))

  console.log('\na host\'s addresses: one workflow, many senders')
  const mine = { aaaaaaaaaaaaaaaaaaaaaaaa: { secret: null, data: { notification: 'Shipping', lines: 2 } }, bbbbbbbbbbbbbbbbbbbbbbbb: { secret: 'pw', data: { notification: 'Returns' } }, cccccccccccccccccccccccc: { enabled: false } }
  const off = engine.registerHookSource(async (id) => mine[id] ? { workflowKey: 'notify', ...mine[id] } : null)
  got.length = 0
  const r2 = await engine.receiveHook('aaaaaaaaaaaaaaaaaaaaaaaa', { awb: 'X1' }, {})
  await finished(r2.runId)
  check('the host\'s address starts the host\'s workflow', r2.workflowId === k1.workflow.id)
  check('the run gets what was posted and the source\'s data', same(got[0] && got[0].body, { awb: 'X1' }) && same(got[0].data, { notification: 'Shipping', lines: 2 }), got[0])
  err = await refusal(engine.receiveHook('bbbbbbbbbbbbbbbbbbbbbbbb', { a: 1 }, {}))
  check('the source\'s own secret is asked for', err && err.status === 403)
  const r3 = await engine.receiveHook('bbbbbbbbbbbbbbbbbbbbbbbb', { a: 1 }, { 'x-hook-secret': 'pw' })
  check('…and with it the call goes through', Boolean(r3.runId))
  err = await refusal(engine.receiveHook('cccccccccccccccccccccccc', { a: 1 }, {}))
  check('an address the host switched off refuses (403)', err && err.status === 403)
  check('the workflow\'s own address still works beside the sources', Boolean((await engine.receiveHook(k1.workflow.trigger.hookId, { a: 1 }, {})).runId))

  console.log('\nan address with its own API key and secret')
  const key = engine.hooks.newApiKey()
  const secret = engine.hooks.newApiSecret()
  check('a new key and secret: URL-safe, long, and different each time', /^hk_[A-Za-z0-9_-]{24}$/.test(key) && /^[A-Za-z0-9_-]{43}$/.test(secret) && engine.hooks.newApiSecret() !== secret, [key, secret])
  mine.dddddddddddddddddddddddd = { apiKey: key, secretHash: engine.hooks.hashSecret(secret), data: { notification: 'Keyed' } }
  mine.eeeeeeeeeeeeeeeeeeeeeeee = { apiKey: 'hk_plain', secret: 'plain-secret' }
  const keyed = [
    ['no key or secret', {}],
    ['the key alone', { 'x-api-key': key }],
    ['the right key, a wrong secret', { 'x-api-key': key, 'x-api-secret': 'nope' }],
    ['a wrong key, the right secret', { 'x-api-key': 'hk_nope', 'x-api-secret': secret }],
    ['the secret\'s hash instead of the secret', { 'x-api-key': key, 'x-api-secret': engine.hooks.hashSecret(secret) }],
    ['the secret as X-Hook-Secret', { 'x-hook-secret': secret }]
  ]
  for (const [name, headers] of keyed) {
    const e = await refusal(engine.receiveHook('dddddddddddddddddddddddd', { a: 1 }, headers))
    check('refused (401, not saying which): ' + name, e && e.status === 401 && e.code === 'HOOK_UNAUTHORIZED' && !/secret does not|key does not/.test(e.message), e && { status: e.status, message: e.message })
  }
  got.length = 0
  const rk = await engine.receiveHook('dddddddddddddddddddddddd', { awb: 'K1' }, { 'x-api-key': key, 'x-api-secret': secret })
  await finished(rk.runId)
  check('the key and the secret (kept only as its hash) let the call through', Boolean(rk.runId) && got[0] && got[0].data.notification === 'Keyed', got[0])
  check('a source may keep the secret itself too', Boolean((await engine.receiveHook('eeeeeeeeeeeeeeeeeeeeeeee', { a: 1 }, { 'x-api-key': 'hk_plain', 'x-api-secret': 'plain-secret' })).runId))
  console.log('\nthe ids an address carries: mtId1–mtId4')
  got.length = 0
  const rm = await engine.receiveHook('aaaaaaaaaaaaaaaaaaaaaaaa', { awb: 'M1' }, {}, { mtId1: 'acme', mtId3: 'store-7', mtId2: '' })
  await finished(rm.runId)
  check('the run reads them as {trigger.mt}: only those given', same(got[0] && got[0].mt, { mtId1: 'acme', mtId3: 'store-7' }), got[0])
  check('the body is as posted, nothing added', same(got[0].body, { awb: 'M1' }), got[0].body)
  check('kept on the run', same((await Run.query().findById(rm.runId)).triggerData.mt, { mtId1: 'acme', mtId3: 'store-7' }))
  got.length = 0
  const rn = await engine.receiveHook('aaaaaaaaaaaaaaaaaaaaaaaa', { awb: 'M2' }, {}, {})
  await finished(rn.runId)
  check('none given: no {trigger.mt}', !(await Run.query().findById(rn.runId)).triggerData.mt)
  for (const [name, mt, re] of [
    ['a key that is not mtId1–4', { company: 'acme' }, /"company" is not one of the address's ids/],
    ['a slash or space in a value', { mtId1: 'a/b' }, /mtId1 may hold letters, digits/],
    ['longer than 100', { mtId2: 'x'.repeat(101) }, /mtId2 may hold/],
    ['not a string', { mtId1: 7 }, /mtId1 may hold/],
    ['not an object', ['acme'], /mtId1 to mtId4/]
  ]) {
    const e = await refusal(engine.receiveHook('aaaaaaaaaaaaaaaaaaaaaaaa', { a: 1 }, {}, mt))
    check('refused (400): ' + name, e && e.status === 400 && e.code === 'HOOK_MT' && re.test(e.message), e && e.message)
  }
  const e401 = await refusal(engine.receiveHook('bbbbbbbbbbbbbbbbbbbbbbbb', { a: 1 }, {}, { mtId1: 'a/b' }))
  check('the caller is checked first: no secret, no word about the ids', e401 && e401.status === 403, e401 && e401.message)
  got.length = 0
  const rmAgain = await engine.runHookAgain(rm.runId)
  await finished(rmAgain.runId)
  check('sent again: the same ids', same(got[0] && got[0].mt, { mtId1: 'acme', mtId3: 'store-7' }), got[0])
  mine.ffffffffffffffffffffffff = { apiKey: 'hk_lonely' }
  err = await refusal(engine.receiveHook('ffffffffffffffffffffffff', { a: 1 }, { 'x-api-key': 'hk_lonely' }))
  check('a source that gives a key with no secret is a mistake, not an open door', err && !err.status && /no secret/.test(err.message), err && err.message)
  delete mine.ffffffffffffffffffffffff
  console.log('\nsent again')
  mine.aaaaaaaaaaaaaaaaaaaaaaaa.data = { notification: 'Shipping', lines: 3 }
  got.length = 0
  const again = await engine.runHookAgain(r2.runId)
  await finished(again.runId)
  check('a hook run started again is a new run of the same workflow', again.runId !== r2.runId && again.workflowId === k1.workflow.id && again.again === r2.runId)
  check('…with the same body, and what the host says now', same(got[0] && got[0].body, { awb: 'X1' }) && got[0].data.lines === 3, got[0])
  check('…and the run it repeats is left as it was', (await Run.query().findById(r2.runId)).status === 'success')
  mine.aaaaaaaaaaaaaaaaaaaaaaaa.enabled = false
  err = await refusal(engine.runHookAgain(r2.runId))
  check('an address switched off since is not sent again (409)', err && err.status === 409 && /turned off/.test(err.message))
  mine.aaaaaaaaaaaaaaaaaaaaaaaa.enabled = true
  err = await refusal(engine.runHookAgain('nope'))
  check('no such run (404)', err && err.status === 404)
  const manual = await engine.runner.startRun(k1.workflow.id, {}, { trigger: 'manual' })
  err = await refusal(engine.runHookAgain(manual.id))
  check('a run no address started is not "sent again" (409)', err && err.status === 409)

  off()
  err = await refusal(engine.receiveHook('aaaaaaaaaaaaaaaaaaaaaaaa', { a: 1 }, {}))
  check('a source removed answers for nothing', err && err.status === 404)

  check('the kinds on offer include hook, with its form', engine.triggers.catalog().some((k) => k.kind === 'hook' && k.fields.some((f) => f.name === 'secret')))
} catch (e) {
  check('no error', false, e.stack || e.message)
} finally {
  await engine.db.conn().destroy().catch(() => {})
  const admin = require('knex')({ client: 'pg', connection: { ...PG, database: 'postgres' } })
  await admin.raw(`DROP DATABASE IF EXISTS "${WF_DB}" WITH (FORCE)`).catch(() => {})
  await admin.destroy()
  const failed = results.filter((c) => !c).length
  console.log(`\n${results.length - failed}/${results.length} passed`)
  process.exit(failed ? 1 : 0)
}
