import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { Sandbox as MSB } from 'microsandbox'
const { Sandbox: FC } = await import(process.env.HOME + '/fc/dist/sandbox/sandbox.js')

const engines = {
  firecracker: {
    create: () => FC.create({memoryMib: 2048}),
    save: vm => vm.checkpoint('prepared'),
    restore: () => FC.fromSnapshot('prepared'),
    run: (vm, command) => vm.exec(command),
  },
  microsandbox: {
    create: () => MSB.builder('source').image('ubuntu:24.04').cpus(2).memory(2048).disableNetwork().create(),
    save: vm => vm.snapshotWith('prepared', c => c.initialCheckpoint('ready').full()),
    restore: i => MSB.restore('prepared:ready').name('child-' + i).cowMemory().restore(),
    async run(vm, command) {
      const out = await vm.exec('/bin/sh', ['-c', command])
      return {stdout: out.stdout(), stderr: out.stderr(), exitCode: out.code}
    },
  },
}

const samples = {}
async function time(name, operation) {
  const start = performance.now()
  const value = await operation()
  ;(samples[name] ??= []).push(performance.now() - start)
  return value
}

const read = 'cat /root/marker /dev/shm/marker'
async function check(engine, vm, command, expected) {
  const result = await engine.run(vm, command)
  assert.equal(result.exitCode, 0, result.stderr)
  assert.equal(result.stdout, expected)
}

async function prepare(engine, name) {
  console.log('Preparing', name)
  console.log("KVM access", process.getgroups(), (await import("node:fs")).statSync("/dev/kvm").mode.toString(8))
  const vm = await engine.create()
  try {
    await check(engine, vm, 'printf disk >/root/marker && printf ram >/dev/shm/marker && sync', '')
    await time(name + '.checkpoint', () => engine.save(vm))
    await check(engine, vm, 'printf changed >/root/marker && printf changed >/dev/shm/marker && ' + read, 'changedchanged')
  } finally {
    await vm.destroy()
  }
}

async function trial(engine, name, i) {
  /** @type {Awaited<ReturnType<typeof engine.restore>>} */
  let vm
  try {
    await time(name + '.ready', async () => {
      vm = await engine.restore(i)
      await check(engine, vm, read, 'diskram')
    })
    for (let j = 0; j < 5; j++) {
      await time(name + '.exec', () => check(engine, vm, 'printf ok', 'ok'))
    }
    await check(engine, vm, 'printf private >/root/marker && printf private >/dev/shm/marker && ' + read, 'privateprivate')
  } finally {
    await vm?.destroy()
  }
}

const active = Object.keys(engines)
async function attempt(name, action) {
  try { await action() }
  catch (error) {
    console.error(name, error)
    active.splice(active.indexOf(name), 1)
    process.exitCode = 1
  }
}
for (const name of [...active]) await attempt(name, () => prepare(engines[name], name))
for (let i = 0; i <= 20 && active.length; i++) {
  for (const name of [...active]) {
    await attempt(name, () => trial(engines[name], i ? name : name + '.warmup', i))
  }
  active.reverse()
  writeFileSync('results.json', JSON.stringify({completedRounds: i, active, samples}, null, 2))
}
for (const [key, values] of Object.entries(samples)) {
  if (!active.includes(key.split('.')[0])) continue
  const sorted = [...values].sort((a,b) => a-b)
  const percentile = p => sorted[Math.ceil(p * sorted.length) - 1].toFixed(2)
  console.log(key, 'n=' + values.length, 'p50=' + percentile(.5), 'p95=' + percentile(.95), 'ms')
}
