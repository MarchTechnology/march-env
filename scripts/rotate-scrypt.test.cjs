'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { scryptSync } = require('node:crypto')

const script = fs.readFileSync(path.join(__dirname, '..', 'march-env'), 'utf8')
const password = 'Synthetic!PasswordOnly123'
const other = 'Synthetic!OtherSecret'
const old = 'scrypt-v1:' + 'ab'.repeat(16) + ':' + 'cd'.repeat(32)
const key = 'SETTINGS_PASSWORD_HASH'
const baseline = { [key]: old, KEEP_SECRET: other, KEEP_EMPTY: '' }
const options = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }

function fixture(t, initial = baseline, behavior = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'march-env-rotate-'))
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
if (JSON.stringify(process.env).includes('Synthetic!PasswordOnly123') || JSON.stringify(process.argv).includes('Synthetic!PasswordOnly123')) process.exit(92);
if (action === 'get') {
  console.log(JSON.stringify({result:'success',available_versions:{'24.24.0':{users:{fixture:{applications:{app:{domain:'example.invalid',app_status:'started',env_vars:envVars}}}}}}}));
} else if (action === 'set') {
  if (behavior === 'failed-write') { console.error('synthetic private error: '+JSON.stringify(envVars)); process.exit(1); }
  const payload = JSON.parse(args[args.indexOf('--env-vars')+1]);
  if (behavior === 'changed-other') payload.KEEP_SECRET = 'unexpected';
  if (behavior === 'extra-key') payload.UNEXPECTED = 'fixture';
  if (behavior === 'verifier-not-stored') payload.SETTINGS_PASSWORD_HASH = envVars.SETTINGS_PASSWORD_HASH;
  fs.writeFileSync(state, JSON.stringify(payload));
  console.log(JSON.stringify({result:'success'}));
} else if (action === 'restart') {
  console.log(JSON.stringify({result:'success'}));
} else process.exit(93);
`)
  const start = script.indexOf('const selectorPrefix =')
  const end = script.indexOf('function selector(args)', start)
  assert.ok(start > 0 && end > start)
  fs.writeFileSync(executable,
    script.slice(0, start) + 'const selectorPrefix = [' + JSON.stringify(process.execPath) + ',' + JSON.stringify(fake) + '];\n\n' + script.slice(end),
    { mode: 0o700 })
  const run = (args = [key], input = password + '\n' + password + '\n') => {
    const result = spawnSync(executable, ['rotate-scrypt', 'app', ...args], {
      input, encoding: 'utf8', env: { ...process.env, TEST_STATE: state, TEST_ACTIONS: actions, TEST_BEHAVIOR: behavior }
    })
    assert.ok(!result.error)
    const output = result.stdout + result.stderr
    for (const secret of [password, other, old]) assert.ok(!output.includes(secret), 'output leaked synthetic secret')
    const actual = JSON.parse(fs.readFileSync(state,'utf8'))[key]
    if (actual && actual !== old) assert.ok(!output.includes(actual), 'output leaked generated verifier')
    return { status: result.status, output }
  }
  return {
    run,
    actions: () => fs.existsSync(actions) ? fs.readFileSync(actions, 'utf8').trim().split('\n') : [],
    map: () => JSON.parse(fs.readFileSync(state, 'utf8'))
  }
}

function assertCompatible(map, plain = password) {
  const match = /^scrypt-v1:([a-f0-9]{32}):([a-f0-9]{64})$/.exec(map[key])
  assert.ok(match)
  assert.equal(match[2], scryptSync(plain, Buffer.from(match[1], 'hex'), 32, options).toString('hex'))
  assert.notEqual(map[key], old)
  assert.deepEqual({ ...map, [key]: old }, baseline)
}

test('rotate-scrypt derives a compatible salted verifier, writes once and restarts after readback', t => {
  const f = fixture(t)
  const result = f.run()
  assert.equal(result.status, 0, result.output)
  assert.match(result.output, /application restarted/)
  assert.deepEqual(f.actions(), ['get','set','get','restart'])
  assertCompatible(f.map())
})

test('rotate-scrypt no-restart preserves exact unrelated values and uses a fresh salt', t => {
  const first = fixture(t), second = fixture(t)
  for (const f of [first, second]) {
    const result = f.run([key, '--no-restart'])
    assert.equal(result.status, 0, result.output)
    assert.match(result.output, /explicit restart skipped/)
    assert.deepEqual(f.actions(), ['get','set','get'])
    assertCompatible(f.map())
  }
  assert.notEqual(first.map()[key].split(':')[1], second.map()[key].split(':')[1])
})

test('rotate-scrypt rejects invalid length, characters or confirmation without reading or writing config', t => {
  for (const input of ['\n\n', password+'\nwrong\n', 'short\nshort\n', 'x'.repeat(65)+'\n'+'x'.repeat(65)+'\n', 'pass word\npass word\n', 'é'.repeat(8)+'\n'+'é'.repeat(8)+'\n']) {
    const f = fixture(t)
    assert.notEqual(f.run([key],input).status, 0)
    assert.deepEqual(f.actions(), [])
    assert.deepEqual(f.map(), baseline)
  }
})

test('rotate-scrypt rejects positional password and invalid target names', t => {
  for (const args of [[], [key, password], ['bad-key']]) {
    const f = fixture(t)
    assert.notEqual(f.run(args,'').status, 0)
    assert.deepEqual(f.actions(), [])
  }
})

test('rotate-scrypt refuses absent or malformed existing verifier without write or restart', t => {
  for (const map of [{ KEEP_SECRET: other }, { ...baseline, [key]: 'not-a-verifier' }]) {
    const f = fixture(t,map)
    assert.notEqual(f.run().status, 0)
    assert.deepEqual(f.actions(), ['get'])
    assert.deepEqual(f.map(), map)
  }
})

test('rotate-scrypt never restarts after write failure or unexpected readback', t => {
  for (const behavior of ['failed-write','changed-other','extra-key','verifier-not-stored']) {
    const f = fixture(t,baseline,behavior)
    assert.notEqual(f.run().status, 0)
    assert.deepEqual(f.actions(), behavior === 'failed-write' ? ['get','set'] : ['get','set','get'])
  }
})
