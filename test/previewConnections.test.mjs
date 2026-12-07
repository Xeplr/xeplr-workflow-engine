// "See a sample" and "Try" call a step's action outside a run: its saved
// connection is resolved the way a run resolves it (withConnections), the
// caller's input is left as it was, and no resolver is a plain refusal.
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const runner = require('../lib/workflowRunner.js')

const results = []
const check = (n, c) => { results.push(c); console.log((c ? '  ok   ' : '  FAIL ') + n) }

const step = { connectionInfoId: 'c1', dbInfoId: 'd1', table: 'orders' }

runner.setConnectionResolver(null)
const refused = await runner.withConnections(step, 'Step check').catch((e) => e)
check('no resolver: refused, naming the step', refused && refused.code === 'NO_CONNECTION_RESOLVER' && /Step check/.test(refused.message))

runner.setConnectionResolver(async (id, { inputs }) => ({ dbType: 'postgres', connection: { host: 'db.' + id, database: inputs.dbInfoId } }))
const out = await runner.withConnections(step, 'Step check')
check('the saved connection becomes its login for the call', out.connection && out.connection.host === 'db.c1' && out.dbType === 'postgres')
check('the rest of the input is kept', out.table === 'orders' && out.dbInfoId === 'd1')
check('the caller\'s input is not changed (nothing to echo or store)', step.connection === undefined)
const plain = await runner.withConnections({ url: 'x' })
check('a step with no saved connection is passed on as it is', plain.url === 'x' && plain.connection === undefined)
runner.setConnectionResolver(null)

const failed = results.filter((r) => !r).length
console.log('\n' + (results.length - failed) + '/' + results.length + ' passed')
process.exit(failed ? 1 : 0)
