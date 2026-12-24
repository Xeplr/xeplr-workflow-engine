// @flags: --preserve-symlinks
// The action catalog — which @xeplr/actions built-ins this app offers.
//
// --preserve-symlinks: with scripts/dev-link.sh, @xeplr/actions is a symlink
// into xeplr-os, and without the flag its requires resolve from THAT folder —
// where its peers (@xeplr/db, @xeplr/utils, knex) are not installed. The flag
// resolves them from this app's node_modules, as a real install does.
//
// A deliberate whitelist, not "register everything the package exports", and
// the reason is in this suite: several entries in that package are PLACEHOLDERS
// — a module with a comment saying the implementation is pending and nothing
// else in it. Registering one would put a name in the catalog, draw it in the
// step picker, and fail at the moment somebody relied on it.
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const catalog = require('../lib/actionCatalog.js')
const actions = require('@xeplr/actions')

const results = []
const check = (name, cond) => { results.push([name, cond]); console.log((cond ? '  ok   ' : '  FAIL ') + name) }

console.log('\ntelling a real action from a placeholder')
// The whole check is: can the registry accept it. A module with no execute is
// not an action however good its name is.
check('a complete module is ready', catalog.isReady({ name: 'x', execute: () => {} }))
check('a module with no executor is not', !catalog.isReady({ name: 'x' }))
check('...nor one with no name', !catalog.isReady({ execute: () => {} }))
check('...nor an empty placeholder', !catalog.isReady({}))
check('...nor nothing at all', !catalog.isReady(undefined))

console.log('\nwhat gets registered')
{
  actions.clear()
  const registered = catalog.registerAll()

  check('something is offered', registered.length > 0)
  check('...and every name is really in the registry', registered.every((n) => actions.has(n)))
  // The names are the MODULES' own, which are kebab-case — `dbFetch` registers
  // as `db-fetch`. The whitelist names the export; the registry names the
  // action. Confusing the two is how a step's actionName stops matching.
  check('the registered names are the actions’ own, not the export keys',
    registered.includes('db-fetch') && !registered.includes('dbFetch'))

  // The one built-in that runs arbitrary executables. Its absence is the point
  // of the whitelist existing at all, so it is asserted rather than assumed.
  check('spawnProgram is NOT offered', !actions.has('spawn-program'))
  check('...and is not in the wanted list either',
    !catalog.WANTED.includes('spawnProgram') && !catalog.WANTED_WITH_META.includes('spawnProgram'))

  // Slack posting is offered as a step — and, since it posts, never run again
  // by itself after a crash.
  check('slackSend is wanted, and not safe to retry',
    catalog.WANTED.includes('slackSend') && !catalog.SAFE_TO_RETRY.includes('slack-send'))

  // notify is a step; its slack sender is registered (notify calls it by
  // name) but, being a function with an `event`, never offered as a step.
  check('notify is offered, and not safe to retry', actions.has('notify') && catalog.catalog().some((a) => a.name === 'notify') && !catalog.SAFE_TO_RETRY.includes('notify'))
  check('...its slack sender is registered, not offered as a step', actions.has('notify-slack') && !catalog.catalog().some((a) => a.name === 'notify-slack') && actions.senders().some((s) => s.name === 'slack'))
  check('...and its email and api senders, also not offered as steps', ['email', 'api'].every((n) => actions.has('notify-' + n) && !catalog.catalog().some((a) => a.name === 'notify-' + n) && actions.senders().some((s) => s.name === n)))
  // action and whatsapp: once the installed @xeplr/actions has them.
  check('...and its action, whatsapp and database senders when actions has them, not offered as steps', [['notifyAction', 'action'], ['notifyWhatsapp', 'whatsapp'], ['notifyDatabase', 'database']].every(([key, n]) => !actions.builtins[key] || (actions.has('notify-' + n) && !catalog.catalog().some((a) => a.name === 'notify-' + n))))

  // A wanted export that the package has not implemented yet is skipped, not
  // registered and not thrown on: the app is perfectly usable without it, and
  // refusing to start would take the product down over an action nobody may be
  // using. It stays in the list so it lands the day the package implements it.
  const wanted = [...catalog.WANTED, ...catalog.WANTED_WITH_META]
  const notReady = wanted.filter((k) => !catalog.isReady(actions.builtins[k]))
  check('a placeholder is skipped rather than registered',
    notReady.every((k) => !actions.has(k)))
  // Plus this app's own actions — LOCAL (e.g. job-run) and HIDDEN
  // (screen-show), both of which registerAll registers alongside the built-ins.
  check('...and registering it did not throw',
    registered.length === wanted.length - notReady.length + catalog.LOCAL.length + catalog.HIDDEN.length)
}

console.log('\noffered: a screen step, now that a host can answer one')
{
  const names = catalog.catalog().map((r) => r.name)
  check('screen-show is in the catalog', names.includes('screen-show') && actions.has('screen-show'))
  const shown = catalog.catalog().find((r) => r.name === 'screen-show')
  check('...asking which screen and which role from lists, and the buttons as words',
    shown.inputSchema.find((f) => f.name === 'screen').optionsFrom === 'screens' &&
    shown.inputSchema.find((f) => f.name === 'assignTo').optionsFrom === 'roles' &&
    shown.inputSchema.find((f) => f.name === 'buttons').type === 'string')
  check('one is hidden: the job action of a step that keeps checking, never a step itself', catalog.HIDDEN.length === 1 &&
    catalog.HIDDEN[0].name === 'workflow-poll' && !names.includes('workflow-poll'))
  require('../lib/schedules.js').jobActions.forEach((a) => actions.register(a))
  const withJobs = catalog.catalog().map((r) => r.name)
  check('the jobs\' own actions, registered by a host, are never offered as steps',
    actions.has('workflow-scheduled') && actions.has('workflow-due') && !withJobs.includes('workflow-scheduled') && !withJobs.includes('workflow-due'))
  check('decide (a step that only branches) is offered', names.includes('decide'))
  check('the file steps are offered, delete among them', ['file-list', 'file-read', 'file-move', 'file-delete'].every((n) => names.includes(n)))
  check('no job-chain actions are left', !names.some((n) => /^job-chain/.test(n)))
}

console.log('\nregistering twice')
{
  // bin/www calls this once, but a reload, a test or a second boot path must
  // not double the catalog — register() overwrites by name, and this is the
  // check that keeps that true.
  const before = actions.list().length
  catalog.registerAll()
  check('leaves the registry the same size', actions.list().length === before)
}

console.log('\nwhat the UI is handed')
{
  const rows = catalog.catalog()
  // Functions with an `event` (notify's senders) are registered, never offered.
  const withEvent = actions.list().filter((a) => a.event).length
  check('one row per registered action, less the hidden ones, the jobs\' own two and the event functions',
    rows.length === actions.list().length - catalog.HIDDEN.length - 2 - withEvent, { rows: rows.length, all: actions.list().length, withEvent })
  check('each has a name', rows.every((r) => typeof r.name === 'string' && r.name))
  // THE SCHEMA IS THE POINT — see the note in actionCatalog.js.
  check('each carries its input schema', rows.every((r) => Array.isArray(r.inputSchema)))
  // Never. It is a function, it would not survive JSON, and an endpoint that
  // hands out executors is an endpoint that explains how to bypass itself.
  check('and none of them carries its executor', rows.every((r) => r.execute === undefined))
  // WHAT A STEP HANDS ON, before anything runs: a reader can be previewed, a
  // writer carries its example, and the preview function itself stays here.
  const byName = Object.fromEntries(rows.map((r) => [r.name, r]))
  check('a step that reads says it can be previewed (file-list, db-fetch)', byName['file-list'].preview === true && byName['db-fetch'].preview === true)
  check('a step that writes cannot, and carries its example output instead (file-delete)',
    byName['file-delete'].preview === false && byName['file-delete'].example && byName['file-delete'].example.deleted === true)
  check('no row carries a preview function', rows.every((r) => typeof r.preview === 'boolean'))
  check('an approval carries its fixed output: decision, the counts, the answers',
    byName.approval.example && byName.approval.example.decision === 'approved' && Array.isArray(byName.approval.example.answers))
}

console.log('\na screen function is not a step')
{
  actions.register({ name: 'checkSalaryBand', event: 'beforeSave', execute: (ctx) => ctx.values })
  actions.register({ name: 'routeByAmount', event: 'decide', execute: () => 'review' })
  const names = catalog.catalog().map((r) => r.name)
  check('a beforeSave function is not offered as a step', !names.includes('checkSalaryBand'))
  check('nor a decide function', !names.includes('routeByAmount'))
  check('...though both are registered, for screens and arrows to pick by name', actions.has('checkSalaryBand') && actions.has('routeByAmount'))
}

check('an API call is offered', require('@xeplr/actions').has('http-request'))
// Who opened, clicked or answered a Send step's email: its step picked from the flow.
const er = catalog.catalog().find((x) => x.name === 'email-results')
check('Email results is offered, its step picked from the flow', Boolean(er) && er.inputSchema.some((f) => f.name === 'step' && f.pickSteps === true))

const failed = results.filter(([, ok]) => !ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
