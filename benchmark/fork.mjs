import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { cpus, homedir } from "node:os";
import { join } from "node:path";
import { LocalContext } from "microsandbox";
import { Sandbox } from "../dist/index.js";

const options = { runtime: "microsandbox" };
const results = { node: process.version, cpu: cpus()[0].model, profiles: [] };
const groups = 5, width = 4;
const check = 'test "$(cat /root/mark)" = disk && test "$(cat /dev/shm/mark)" = ram';
const offline = `for nic in /sys/class/net/*; do
  test ! -e "$nic/device" || exit 1
  case "$nic" in */lo|*/dummy0) ;; *) exit 1;; esac
done
! grep -Eq '^[^ ]+[[:space:]]+00000000[[:space:]]' /proc/net/route`;

async function run(vm, command) {
  if (vm.runtime === options.runtime) {
    const out = await vm.exec(command);
    assert.equal(out.exitCode, 0, out.stderr || command);
  } else {
    const out = await vm.exec("/bin/sh", ["-c", command]);
    assert.equal(out.code, 0, out.stderr() || command);
  }
}

async function sample(startChild) {
  const start = performance.now();
  const child = await startChild();
  const returned = performance.now();
  try {
    await run(child, check);
    const ready = performance.now();
    await run(child, offline);
    await run(child, "echo private >/root/mark && echo private >/dev/shm/mark");
    return { api: returned - start, ready: ready - start };
  } finally {
    await child.destroy({ force: true });
  }
}

function percentile(values, p = 0.5) {
  return values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1];
}

function summarize({ label, batches, native }) {
  const methods = Object.keys(batches[0].samples);
  const lines = [label + " cpu=" + results.cpu + " native=" + native];
  for (const name of methods) {
    const all = batches.flatMap(b => b.samples[name]);
    const ready = all.map(s => s.ready);
    const totals = [1, 2, width].map(n => percentile(batches.map(b =>
      b.samples[name].slice(0, n).reduce((sum, s) => sum + s.ready,
        name === "restore" ? b.capture + b.remove : 0)
    )).toFixed(1));
    lines.push(label + " " + name + " n=" + ready.length +
      " api50=" + percentile(all.map(s => s.api)).toFixed(1) +
      " ready50=" + percentile(ready).toFixed(1) +
      " ready95=" + percentile(ready, .95).toFixed(1) +
      " first50=" + percentile(batches.map(b => b.samples[name][0].ready)).toFixed(1) +
      " later50=" + percentile(batches.flatMap(b => b.samples[name].slice(1).map(s => s.ready))).toFixed(1) +
      " totals1/2/4=" + totals.join("/"));
    lines.push(label + " " + name + " ms=" + ready.map(Math.round).join(","));
  }
  lines.push(label + " capture50=" + percentile(batches.map(b => b.capture)).toFixed(1) +
    " remove50=" + percentile(batches.map(b => b.remove)).toFixed(1));
  for (const line of lines) console.log("RESULT " + line);
}

async function profile(memoryMib, loaded = false) {
  const label = memoryMib + (loaded ? "-loaded" : "-idle");
  console.log("Starting " + label);
  const data = { label, batches: [], native: "same parent" };
  const local = new LocalContext({ home: join(homedir(), ".hearth", "msb") });
  const seed = await Sandbox.create({ ...options, memoryMib });
  const seedKey = "seed-" + randomUUID();
  let nativeParent;
  try {
    await run(seed, offline);
    await seed.snapshot(seedKey);
    try {
      // Only restore our verified no-NIC seed. The SDK infers that hardware
      // layout from the checkpoint without calling disableNetwork() again.
      nativeParent = await local.sandboxes.restore("hearth-" + seedKey + ":saved")
        .name("control-" + randomUUID()).cowMemory().restore();
    } finally {
      await Sandbox.deleteSnapshot(seedKey, options);
    }
    await run(nativeParent, offline);
    // Benchmark only. Wrap this exact SDK instance in the compiled Hearth
    // adapter so parent history, guest RAM and dirty disk are identical.
    const source = new seed.constructor(nativeParent);
    await run(source, "echo disk >/root/mark && echo ram >/dev/shm/mark");
    if (loaded) {
      await run(source, "dd if=/dev/urandom of=/dev/shm/data bs=1M count=512 && " +
        "dd if=/dev/urandom of=/root/data bs=1M count=128 && sync");
    }
    // Batch zero warms every path.
    for (let i = 0; i <= groups; i++) {
      const key = "bench-" + randomUUID();
      const start = performance.now();
      await source.checkpoint(key);
      const batch = { capture: performance.now() - start, samples: {} };
      try {
        const paths = {
          fork: () => source.fork(),
          restore: () => Sandbox.fromSnapshot(key, options),
        };
        paths.native = () => nativeParent.fork("child-" + randomUUID());
        const order = Object.keys(paths);
        order.push(...order.splice(0, i % order.length));
        for (let j = 0; j < (i ? width : 1); j++) {
          // Rotate the first method so one path does not always go first.
          for (const method of order) {
            (batch.samples[method] ??= []).push(await sample(paths[method]));
          }
          order.push(order.shift());
        }
        await run(source, check);
      } finally {
        const beforeRemove = performance.now();
        await Sandbox.deleteSnapshot(key, options);
        batch.remove = performance.now() - beforeRemove;
      }
      if (i) data.batches.push(batch);
    }
  } finally {
    try { await nativeParent?.destroy({ force: true }); }
    finally { await seed.destroy(); }
  }
  results.profiles.push(data);
  await writeFile("benchmark/results.json", JSON.stringify(results, null, 2));
  summarize(data);
}

const selected = process.argv[2];
if (!selected || selected === "512-idle") await profile(512);
if (!selected || selected === "2048-idle") await profile(2048);
if (!selected || selected === "2048-loaded") await profile(2048, true);
assert.ok(results.profiles.length, "Unknown profile");
