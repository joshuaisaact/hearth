// Opt in explicitly. Exercises the built SDK on a real virtualization host.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { LocalContext } from "microsandbox";
import { Sandbox } from "../dist/index.js";

const options = { runtime: "microsandbox" };
const name = "test-" + randomUUID();
const dir = await mkdtemp(join(tmpdir(), "hearth-"));
// Exercise cold preparation in an isolated store, even on a developer machine.
process.env.HOME = dir;
assert.equal(homedir(), dir);
const instances = new Set();
const saved = [];
const local = new LocalContext({ home: join(homedir(), ".hearth", "msb") });
async function baseId(memoryMib) {
  const bases = (await local.snapshots.list()).filter(g =>
    g.name.startsWith("base-") && g.name.endsWith("-" + memoryMib));
  assert.equal(bases.length, 1);
  return (await bases[0].getCheckpoint("saved")).id;
}
async function track(promise) {
  const vm = await promise;
  instances.add(vm);
  return vm;
}
async function offline(vm) {
  // Some guest kernels register a virtual dummy0 even without a NIC.
  const result = await vm.exec(`
    set -eu
    for iface in /sys/class/net/*; do
      test ! -e "$iface/device"
      basename "$iface"
    done
    cat /proc/net/route >&2
  `);
  assert.equal(result.exitCode, 0);
  const interfaces = result.stdout.trim().split("\n");
  assert.ok(interfaces.includes("lo"));
  assert.deepEqual(interfaces.filter(name => name !== "dummy0"), ["lo"]);
  assert.doesNotMatch(result.stderr, /^\S+\s+00000000\s/m);
}

const failures = [];
try {
  const start = performance.now();
  const source = await track(Sandbox.create({ ...options, memoryMib: 512 }));
  const firstMs = performance.now() - start;
  const base = await baseId(512);
  assert.equal(source.runtime, "microsandbox");
  await offline(source);
  assert.deepEqual(await source.exec('printf "%s:%s" "$PWD" "$VALUE"; printf err >&2; exit 7', {
    cwd: "/tmp", env: { VALUE: "hello world" }, timeout: 5000,
  }), { stdout: "/tmp:hello world", stderr: "err", exitCode: 7 });

  const bytes = Buffer.from([0, 255, 42, 0]);
  await writeFile(join(dir, "in"), bytes);
  await source.uploadFile(join(dir, "in"), "/tmp/blob");
  await source.downloadFile("/tmp/blob", join(dir, "out"));
  assert.deepEqual(await readFile(join(dir, "out")), bytes);
  console.log("PASS offline, command options and file transfer");

  const shell = source.spawn('read line; printf "answer=%s" "$line"', { interactive: true });
  let output = "";
  shell.stdout.on("data", chunk => { output += chunk; });
  shell.resize(90, 27);
  shell.stdin.write("hello\n");
  assert.equal((await shell.wait()).exitCode, 0);
  assert.match(output, /answer=hello/);
  console.log("PASS interactive terminal");

  await source.writeFile("/root/state", "disk");
  await source.writeFile("/dev/shm/state", "ram");
  const warmStart = performance.now();
  const clean = await track(Sandbox.create({ ...options, memoryMib: 512 }));
  const warmMs = performance.now() - warmStart;
  await offline(clean);
  assert.equal(await baseId(512), base);
  assert.equal((await clean.exec("test ! -e /root/state && test ! -e /dev/shm/state")).exitCode, 0);
  await clean.destroy();
  assert.deepEqual(await Sandbox.listSnapshots(options), []);
  console.log("PASS reusable clean base, first/warm create ms", Math.round(firstMs), Math.round(warmMs));

  await source.checkpoint(name);
  saved.push(name);
  await assert.rejects(source.checkpoint(name));
  await source.writeFile("/root/state", "parent");
  await source.writeFile("/dev/shm/state", "current");
  assert.ok((await Sandbox.listSnapshots(options)).some(s => s.id === name && s.createdAt));
  const restored = await track(Sandbox.fromSnapshot(name, options));
  await offline(restored);
  assert.equal(await restored.readFile("/root/state"), "disk");
  assert.equal(await restored.readFile("/dev/shm/state"), "ram");
  await restored.destroy();
  console.log("PASS full snapshot, duplicate refusal, CoW restore");

  // Keep siblings alive concurrently. The runtime serializes capture on one source.
  const before = await availableKiB();
  const forkStart = performance.now();
  const a = await track(source.fork());
  const forkMs = performance.now() - forkStart;
  const b = await track(source.fork());
  await Promise.all([offline(a), offline(b)]);
  assert.equal(await a.readFile("/dev/shm/state"), "current");
  await Promise.all([a.writeFile("/root/state", "a"), b.writeFile("/root/state", "b")]);
  assert.deepEqual(await Promise.all([source, a, b].map(vm => vm.readFile("/root/state"))),
    ["parent", "a", "b"]);
  await a.writeFile("/dev/shm/state", "private");
  assert.deepEqual(await Promise.all([source, b].map(vm => vm.readFile("/dev/shm/state"))),
    ["current", "current"]);
  const nested = await track(a.fork());
  await offline(nested);
  assert.equal(await nested.readFile("/dev/shm/state"), "private");
  await nested.writeFile("/root/state", "nested");
  assert.equal(await a.readFile("/root/state"), "a");
  await nested.destroy();
  console.log("PASS native siblings and nested fork, first fork ms", Math.round(forkMs),
    "host MemAvailable delta KiB (includes host noise)", before - await availableKiB());

  await source.destroy();
  await b.destroy();
  const branchName = name + "-branch";
  await a.snapshot(branchName);
  saved.push(branchName);
  const reopened = await track(Sandbox.fromSnapshot(branchName, options));
  await offline(reopened);
  assert.equal(await reopened.readFile("/root/state"), "a");
  assert.equal(await reopened.readFile("/dev/shm/state"), "private");
  const next = await track(reopened.fork());
  await reopened.destroy();
  await offline(next);
  assert.equal(await next.readFile("/root/state"), "a");
  await next.destroy();
  console.log("PASS reopen saved branch and fork after original parent exits");

  // The previous adapter saved directly from a disableNetwork() guest.
  const legacyName = name + "-legacy";
  const legacy = await local.sandboxes.builder("old-" + randomUUID())
    .image("ubuntu:24.04").cpus(2).memory(512).disableNetwork().create();
  const legacyCleanup = { destroy: () => legacy.destroy({ force: true }) };
  instances.add(legacyCleanup);
  try {
    await legacy.fs().write("/root/legacy", "old format");
    await legacy.snapshotWith("hearth-" + legacyName, c => c.initialCheckpoint("saved").full());
    saved.push(legacyName);
  } finally {
    await legacyCleanup.destroy();
    instances.delete(legacyCleanup);
  }
  const prior = await track(Sandbox.fromSnapshot(legacyName, options));
  const derived = await track(prior.fork());
  await offline(prior);
  await offline(derived);
  assert.equal(await derived.readFile("/root/legacy"), "old format");
  await prior.destroy();
  await derived.destroy();
  console.log("PASS direct offline snapshot compatibility and native fork");

  const standard = await track(Sandbox.create(options));
  await offline(standard);
  assert.notEqual(await baseId(2048), base);
  assert.equal(await baseId(512), base);
  const standardChild = await track(standard.fork());
  await offline(standardChild);
  console.log("PASS distinct 512 MiB and default 2 GiB bases and offline default fork");
} catch (error) {
  failures.push(error);
} finally {
  let stopped = true;
  for (const vm of [...instances].reverse()) {
    try { await vm.destroy(); }
    catch (error) { stopped = false; failures.push(error); }
  }
  for (const id of saved.reverse()) {
    try { await Sandbox.deleteSnapshot(id, options); }
    catch (error) { failures.push(error); }
  }
  try { assert.deepEqual(await Sandbox.listSnapshots(options), []); }
  catch (error) { failures.push(error); }
  if (stopped) {
    try { await rm(dir, { recursive: true, force: true }); }
    catch (error) { failures.push(error); }
  } else {
    console.error("Retained temporary store after failed shutdown", dir);
  }
}
if (failures.length) throw new AggregateError(failures, "Microsandbox test or cleanup failed");
console.log("PASS cleanup");

async function availableKiB() {
  return Number(/^MemAvailable:\s+(\d+)/m.exec(await readFile("/proc/meminfo", "utf8"))[1]);
}
