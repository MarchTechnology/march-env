'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const script = fs.readFileSync(path.join(__dirname, '..', 'march-env'), 'utf8')
const password = 'Synthetic!Password123'
const preserved = 'Synthetic!OtherSecret'
const oldValue = 'Synthetic-Verifier'
const baseline = { OLD_HASH: oldValue, OLD_DEPRECATED: 'obsolete-fixture', KEEP_SECRET: preserved, KEEP_EMPTY: '' }

function fixture(t, initial = baseline, behavior = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'march-env-replace-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const state = path.join(dir, 'state.json')
  const actions = path.join(dir, 'actions.log')
  const fake = path.join(dir, 'selector.cjs')
  const executable = path.join(dir, 'march-env')
  fs.writeFileSync(state, JSON.stringify(initial), { mode: 0o600 })
  fs.writeFileSync(fake, `
const fs = require('node:fs');
const state = process.env.TEST_STATE;
const log = process.env.TEST_ACTIONS;
const behavior = process.env.TEST_BEHAVIOR;
const [,, action, ...args] = process.argv;
const envVars = JSON.parse(fs.readFileSync(state,'utf8'));
fs.appendFileSync(log, action + '\\n');
if (Object.keys(process.env).some(k => k.startsWith('MARCH_ENV_VALUE_'))) process.exit(91);
if (action === 'get') {
  console.log(JSON.stringify({result:'success',available_versions:{'24.24.0':{users:{fixture:{applications:{app:{domain:'example.invalid',app_status:'started',env_vars:envVars}}}}}}}));
} else if (action === 'set') {
  if (behavior === 'failed-write') { console.error('synthetic private error: '+JSON.stringify(envVars)); process.exit(1); }
  const payload = JSON.parse(args[args.indexOf('--env-vars')+1]);
  if (behavior === 'changed-other') payload.KEEP_SECRET = 'unexpected';
  if (behavior === 'extra-key') payload.UNEXPECTED = 'fixture';
  if (behavior === 'old-key-retained') payload.OLD_HASH = 'fixture';
  fs.writeFileSync(state, JSON.stringify(payload));
  console.log(JSON.stringify({result:'success'}));
} else if (action === 'restart') {
  console.log(JSON.stringify({result:'success'}));
} else process.exit(93);
`)
  // Replace only the fixed production executable selection in an isolated copy.
  const start = script.indexOf('const selectorPrefix =')
  const end = script.indexOf('function selector(args)', start)
  assert.ok(start > 0 && end > start)
  fs.writeFileSync(executable,
    script.slice(0, start) + 'const selectorPrefix = [' + JSON.stringify(process.execPath) + ',' + JSON.stringify(fake) + '];\n\n' + script.slice(end),
    { mode: 0o700 })
  const run = (args = ['NEW_PASSWORD', 'OLD_HASH', 'OLD_DEPRECATED'], input = password + '\n' + password + '\n') => {
    const result = spawnSync(executable, ['replace-key', 'app', ...args], {
      input, encoding: 'utf8', env: { ...process.env, TEST_STATE: state, TEST_ACTIONS: actions, TEST_BEHAVIOR: behavior }
    })
    assert.ok(!result.error)
    const output = result.stdout + result.stderr
    for (const secret of [password, preserved, oldValue]) assert.ok(!output.includes(secret), 'output leaked synthetic secret')
    return { status: result.status, output }
  }
  return {
    run,
    actions: () => fs.existsSync(actions) ? fs.readFileSync(actions, 'utf8').trim().split('\n') : [],
    map: () => JSON.parse(fs.readFileSync(state, 'utf8'))
  }
}

test('replace-key performs one write, verifies entire map and skips explicit restart', t => {
  const f = fixture(t)
  const r = f.run()
  assert.equal(r.status, 0, r.output)
  assert.match(r.output, /explicit restart skipped/)
  assert.deepEqual(f.actions(), ['get','set','get'])
  assert.deepEqual(f.map(), { KEEP_SECRET: preserved, KEEP_EMPTY: '', NEW_PASSWORD: password })
})

test('replace-key permits optional old key to be absent and explicit restart after verification', t => {
  const f = fixture(t, { OLD_HASH: oldValue, KEEP_SECRET: preserved })
  const r = f.run(['NEW_PASSWORD', 'OLD_HASH', 'OLD_DEPRECATED', '--restart'])
  assert.equal(r.status, 0, r.output)
  assert.deepEqual(f.actions(), ['get','set','get','restart'])
  assert.deepEqual(f.map(), { KEEP_SECRET: preserved, NEW_PASSWORD: password })
})

test('replace-key rejects empty or mismatched input without selector access', t => {
  for (const input of ['\n\n', password + '\nwrong\n']) {
    const f = fixture(t)
    assert.notEqual(f.run(undefined, input).status, 0)
    assert.deepEqual(f.actions(), [])
    assert.deepEqual(f.map(), baseline)
  }
})

test('replace-key rejects malformed or duplicate names before input or selector access', t => {
  for (const args of [['NEW_PASSWORD'], ['NEW_PASSWORD','NEW_PASSWORD'], ['NEW_PASSWORD','OLD_HASH','OLD_HASH'], ['NEW_PASSWORD','bad-key'], ['NEW_PASSWORD','']]) {
    const f = fixture(t)
    assert.notEqual(f.run(args, '').status, 0)
    assert.deepEqual(f.actions(), [])
    assert.deepEqual(f.map(), baseline)
  }
})

test('replace-key fails closed if new key exists or no retired key exists', t => {
  for (const map of [{ ...baseline, NEW_PASSWORD: 'existing-fixture' }, { KEEP_SECRET: preserved }]) {
    const f = fixture(t, map)
    assert.notEqual(f.run().status, 0)
    assert.deepEqual(f.actions(), ['get'])
    assert.deepEqual(f.map(), map)
  }
})

test('replace-key never restarts on write failure or readback drift', t => {
  for (const behavior of ['failed-write','changed-other','extra-key','old-key-retained']) {
    const f = fixture(t, baseline, behavior)
    assert.notEqual(f.run(['NEW_PASSWORD','OLD_HASH','OLD_DEPRECATED','--restart']).status, 0)
    assert.deepEqual(f.actions(), behavior === 'failed-write' ? ['get','set'] : ['get','set','get'])
  }
})
