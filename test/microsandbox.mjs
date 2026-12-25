// Opt in explicitly. Exercises the built SDK on a real virtualization host.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Sandbox } from "../dist/index.js";

const options = { runtime: "microsandbox" };
const name = "test-" + randomUUID();
const dir = await mkdtemp(join(tmpdir(), "hearth-"));
const instances = new Set();
const saved = [];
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

try {
  const source = await track(Sandbox.create({ ...options, memoryMib: 512 }));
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
  const a = await track(source.fork());
  const b = await track(source.fork());
  await Promise.all([offline(a), offline(b)]);
  assert.equal(await a.readFile("/dev/shm/state"), "current");
  await Promise.all([a.writeFile("/root/state", "a"), b.writeFile("/root/state", "b")]);
  assert.deepEqual(await Promise.all([source, a, b].map(vm => vm.readFile("/root/state"))),
    ["parent", "a", "b"]);
  console.log("PASS sibling forks, host MemAvailable delta KiB (includes host noise)", before - await availableKiB());

  await source.destroy();
  await b.destroy();
  const branchName = name + "-branch";
  await a.snapshot(branchName);
  saved.push(branchName);
  const reopened = await track(Sandbox.fromSnapshot(branchName, options));
  await offline(reopened);
  assert.equal(await reopened.readFile("/root/state"), "a");
  assert.equal(await reopened.readFile("/dev/shm/state"), "current");
  console.log("PASS reopen saved branch after parent and siblings exit");
} finally {
  for (const vm of [...instances].reverse()) await vm.destroy();
  for (const id of saved.reverse()) await Sandbox.deleteSnapshot(id, options);
  await rm(dir, { recursive: true, force: true });
}
assert.ok(!(await Sandbox.listSnapshots(options)).some(s => saved.includes(s.id)));
console.log("PASS cleanup");

async function availableKiB() {
  return Number(/^MemAvailable:\s+(\d+)/m.exec(await readFile("/proc/meminfo", "utf8"))[1]);
}
