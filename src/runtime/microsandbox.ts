import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Checkpoint, ExecHandle, ExecOptionsBuilder, Sandbox as VM } from "microsandbox";
import type { SpawnHandle } from "../agent/client.js";
import { ResourceError, SnapshotCleanupError } from "../errors.js";
import type { ExecOptions, ExecResult, SnapshotInfo, SpawnOptions } from "../sandbox/types.js";
import type { MicrosandboxInstance } from "./types.js";

async function context() {
  if (Number(process.versions.node.split(".")[0]) < 22) {
    throw new ResourceError("Microsandbox requires Node.js 22 or newer.");
  }
  const { LocalContext } = await import("microsandbox").catch(cause => {
    throw new ResourceError("Install microsandbox@0.8.7 alongside Hearth on a supported host.", { cause });
  });
  // Do not inherit a configured cloud destination or mix in unrelated snapshots.
  return new LocalContext({ home: join(homedir(), ".hearth", "msb") });
}

function group(name: string): string {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(name)) throw new ResourceError("Invalid snapshot name");
  return "hearth-" + name;
}

// The group is private to Hearth, versioned with the image, hardware and SDK.
// Only in-flight work is held in memory. Restarting Hearth reuses the disk cache.
const preparing = new Map<string, Promise<Checkpoint>>();

async function prepare(key: string, memoryMib: number): Promise<Checkpoint> {
  const local = await context();
  const find = async () => (await local.snapshots.list()).find(g => g.name === key);
  const cached = await find();
  if (cached) return cached.getCheckpoint("saved");

  const seed = await local.sandboxes.builder("seed-" + randomUUID())
    .image("ubuntu:24.04").cpus(2).memory(memoryMib).disableNetwork().create();
  try {
    await requireOffline(seed);
    try {
      const { checkpoint } = await seed.snapshotWith(key, c => c.initialCheckpoint("saved").full());
      return checkpoint;
    } catch (error) {
      // A separate Hearth process may have published the same group first.
      const { SnapshotAlreadyExistsError } = await import("microsandbox");
      if (!(error instanceof SnapshotAlreadyExistsError)) throw error;
      const winner = await find();
      if (!winner) throw error;
      return winner.getCheckpoint("saved");
    }
  } finally {
    await seed.destroy({ force: true });
  }
}

async function requireOffline(vm: VM): Promise<void> {
  const config = await vm.config();
  const network = config.spec.network;
  if (config.kind !== "local" || !network || typeof network !== "object" ||
      !("enabled" in network) || network.enabled !== false) {
    throw new ResourceError("Microsandbox did not confirm an offline local VM");
  }
}

async function checkedInstance(vm: VM): Promise<MicrosandboxInstance> {
  try {
    await requireOffline(vm);
    return new Instance(vm);
  } catch (error) {
    await vm.destroy({ force: true });
    throw error;
  }
}

async function openOffline(checkpoint: Checkpoint, memoryMib?: number): Promise<MicrosandboxInstance> {
  // 0.8.7's disableNetwork() on restore records host resource settings that
  // prevent native fork. Require a full, local, NIC-free hardware manifest
  // before allowing the SDK to reconstruct the captured device layout.
  if (checkpoint.referenceKind !== "path" || checkpoint.scope !== "full") {
    throw new ResourceError("Expected a full local Microsandbox checkpoint");
  }
  const state = await checkpoint.state();
  const path = join(checkpoint.reference, "checkpoint", "checkpoint.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  if (state.kind !== "checkpoint" || manifest?.checkpoint_id !== state.checkpointId ||
      !Array.isArray(manifest.resources) || !manifest.resources.length ||
      !manifest.resources.every((r: { kind?: unknown }) => typeof r?.kind === "string" && r.kind !== "network") ||
      !Array.isArray(manifest.devices) || !manifest.devices.length ||
      !manifest.devices.every((d: { device_type?: unknown }) =>
        Number.isInteger(d?.device_type) && d.device_type !== 1)) { // VIRTIO_ID_NET
    throw new ResourceError("Expected an offline Microsandbox checkpoint without a network device");
  }
  if (memoryMib !== undefined &&
      (manifest.geometry?.memory_mib !== memoryMib || manifest.geometry?.vcpus !== 2)) {
    throw new ResourceError("Prepared Microsandbox checkpoint has incompatible hardware");
  }
  // Restore the inspected checkpoint identity, never a mutable group head.
  return checkedInstance(await checkpoint.spawnSandboxWith(b =>
    b.name("hearth-" + randomUUID()).cowMemory()));
}

export async function create(memoryMib = 2048): Promise<MicrosandboxInstance> {
  if (!Number.isInteger(memoryMib) || memoryMib < 128 || memoryMib > 32768) {
    throw new ResourceError("memoryMib must be an integer between 128 and 32768");
  }
  const key = `base-v1-msb087-ubuntu2404-${process.platform}-${process.arch}-2-${memoryMib}`;
  let pending = preparing.get(key);
  if (!pending) {
    pending = prepare(key, memoryMib).finally(() => preparing.delete(key));
    preparing.set(key, pending);
  }
  return openOffline(await pending, memoryMib);
}

export async function restore(name: string): Promise<MicrosandboxInstance> {
  const key = group(name);
  const saved = await (await context()).snapshots.get(key);
  return openOffline(await saved.getCheckpoint("saved"));
}

export async function listSnapshots(): Promise<SnapshotInfo[]> {
  const groups = await (await context()).snapshots.list();
  return Promise.all(groups.filter(g => g.name.startsWith("hearth-")).map(async g => ({
    id: g.name.slice("hearth-".length),
    createdAt: (await g.getCheckpoint("saved")).createdAt,
  })));
}

export async function deleteSnapshot(name: string): Promise<void> {
  const key = group(name);
  const saved = await (await context()).snapshots.get(key);
  await saved.remove();
}

function commandOptions(command: string, options: ExecOptions) {
  return (b: InstanceType<typeof ExecOptionsBuilder>) => {
    b.args(["-c", command]);
    if (options.cwd) b.cwd(options.cwd);
    if (options.env) b.envs(options.env);
    if (options.timeout !== undefined) b.timeoutMilliseconds(options.timeout);
    return b;
  };
}

class Instance implements MicrosandboxInstance {
  readonly runtime = "microsandbox" as const;
  private closing?: Promise<void>;

  constructor(private readonly vm: VM) {}

  private get live(): VM {
    if (this.closing) throw new ResourceError("Sandbox has been destroyed");
    return this.vm;
  }

  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const out = await this.live.execWith("/bin/sh", commandOptions(command, options));
    return { stdout: out.stdout(), stderr: out.stderr(), exitCode: out.code };
  }

  spawn(command: string, options: SpawnOptions = {}): SpawnHandle {
    const handle = this.live.execStreamWith("/bin/sh", b =>
      commandOptions(command, options)(b).tty(!!options.interactive).stdinPipe());
    return stream(handle, options);
  }

  async attachShell(): Promise<number> {
    return this.live.attach("/bin/bash", ["-l"]);
  }

  async readFile(path: string): Promise<string> {
    return this.live.fs().readToString(path);
  }

  async writeFile(path: string, content: string | Buffer): Promise<void> {
    await this.live.fs().write(path, content);
  }

  async uploadFile(hostPath: string, guestPath: string): Promise<void> {
    await this.live.fs().copyFromHost(hostPath, guestPath);
  }

  async downloadFile(guestPath: string, hostPath: string): Promise<void> {
    await this.live.fs().copyToHost(guestPath, hostPath);
  }

  async fork(): Promise<MicrosandboxInstance> {
    return checkedInstance(await this.live.fork("hearth-" + randomUUID()));
  }

  async checkpoint(name: string): Promise<string> {
    await this.live.snapshotWith(group(name), capture => capture.initialCheckpoint("saved").full());
    return name;
  }

  async snapshot(name: string): Promise<string> {
    await this.checkpoint(name);
    try {
      await this.destroy();
    } catch (cause) {
      throw new SnapshotCleanupError(name, cause);
    }
    return name;
  }

  destroy(): Promise<void> {
    this.closing ??= this.vm.destroy({ force: true }).catch(error => {
      this.closing = undefined;
      throw error;
    });
    return this.closing;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.destroy();
  }
}

// Hearth returns a handle synchronously. Queue input in order until the SDK opens stdin.
function stream(open: Promise<ExecHandle>, options: SpawnOptions): SpawnHandle {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const ready = open.then(async handle => {
    try {
      if (options.interactive) await handle.resize(options.rows ?? 24, options.cols ?? 80);
      const sink = await handle.takeStdin();
      if (!sink) throw new ResourceError("Microsandbox stdin unavailable");
      return { handle, sink };
    } catch (error) {
      await handle.kill().catch(() => {});
      throw error;
    }
  });
  // A write can wait for guest stdin capacity. Keep PTY control independent.
  const queues = { input: Promise.resolve(), resize: Promise.resolve() };
  let inputError: unknown;
  let finished = false;
  const enqueue = (queue: keyof typeof queues, fn: (session: Awaited<typeof ready>) => Promise<void>) => {
    if (finished) return;
    queues[queue] = queues[queue].then(async () => {
      if (!finished && !inputError) await fn(await ready);
    }).catch(error => {
      inputError ??= error;
      if (!finished) void open.then(h => h.kill()).catch(() => {});
    });
  };
  const completion = ready.then(async ({ handle }) => {
    const decoders = { stdout: new StringDecoder(), stderr: new StringDecoder() };
    for await (const event of handle) {
      if (event.kind === "stdout" || event.kind === "stderr") {
        const data = decoders[event.kind].write(Buffer.from(event.data));
        if (data) (event.kind === "stdout" ? stdout : stderr).emit("data", data);
      }
    }
    for (const [channel, decoder] of [[stdout, decoders.stdout], [stderr, decoders.stderr]] as const) {
      const rest = decoder.end();
      if (rest) channel.emit("data", rest);
    }
    const status = await handle.wait();
    // The SDK releases blocked stdin writers on exit. Collect their failures
    // even when the JS write promise settles just after the exit event.
    finished = true;
    await Promise.all([queues.input, queues.resize]);
    if (inputError) throw inputError;
    return { exitCode: status.code };
  }).finally(() => { finished = true; });
  // A caller may attach listeners long before calling wait().
  void completion.catch(() => {});
  return {
    stdout, stderr,
    stdin: {
      write: data => enqueue("input", async ({ sink }) => { await sink.write(data); }),
      close: () => enqueue("input", async ({ sink }) => { await sink.close(); }),
    },
    resize: (cols, rows) => enqueue("resize", ({ handle }) => handle.resize(rows, cols)),
    kill: () => { void open.then(h => h.kill()).catch(() => {}); },
    keepalive() {}, // Native sessions do not use Hearth's vsock heartbeat.
    wait: () => completion,
  };
}
