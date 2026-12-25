import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ExecHandle, ExecOptionsBuilder, RestoreBuilder, Sandbox as VM } from "microsandbox";
import type { SpawnHandle } from "../agent/client.js";
import { ResourceError } from "../errors.js";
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

export async function create(memoryMib = 2048): Promise<MicrosandboxInstance> {
  if (!Number.isInteger(memoryMib) || memoryMib < 128 || memoryMib > 32768) {
    throw new ResourceError("memoryMib must be an integer between 128 and 32768");
  }
  const local = await context();
  const vm = await local.sandboxes.builder("hearth-" + randomUUID())
    .image("ubuntu:24.04").cpus(2).memory(memoryMib).disableNetwork().create();
  return new Instance(vm);
}

function offlineRestore(builder: RestoreBuilder) {
  return builder.name("hearth-" + randomUUID()).disableNetwork().cowMemory();
}

export async function restore(name: string): Promise<MicrosandboxInstance> {
  const selector = group(name) + ":saved";
  const local = await context();
  return new Instance(await offlineRestore(local.sandboxes.restore(selector)).restore());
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
    // 0.8.7 refuses native fork for disableNetwork() guests. Restore an
    // explicit checkpoint without inheriting any host resource bindings.
    const { snapshot, checkpoint } = await this.live.snapshotWith(
      "branch-" + randomUUID(), capture => capture.initialCheckpoint("saved").full(),
    );
    let child: VM | undefined;
    try {
      child = await checkpoint.spawnSandboxWith(offlineRestore);
      return new Instance(child);
    } finally {
      try {
        await snapshot.remove();
      } catch (error) {
        await child?.destroy({ force: true });
        throw error;
      }
    }
  }

  async checkpoint(name: string): Promise<string> {
    await this.live.snapshotWith(group(name), capture => capture.initialCheckpoint("saved").full());
    return name;
  }

  async snapshot(name: string): Promise<string> {
    await this.checkpoint(name);
    await this.destroy();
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
  let input = Promise.resolve();
  let inputError: unknown;
  let finished = false;
  const enqueue = (fn: (session: Awaited<typeof ready>) => Promise<void>) => {
    if (finished) return;
    input = input.then(async () => {
      if (!finished && !inputError) await fn(await ready);
    }).catch(error => {
      inputError ??= error;
      void open.then(h => h.kill()).catch(() => {});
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
    if (inputError) throw inputError;
    return { exitCode: status.code };
  }).finally(() => { finished = true; });
  // A caller may attach listeners long before calling wait().
  void completion.catch(() => {});
  return {
    stdout, stderr,
    stdin: {
      write: data => enqueue(async ({ sink }) => { await sink.write(data); }),
      close: () => enqueue(async ({ sink }) => { await sink.close(); }),
    },
    resize: (cols, rows) => enqueue(({ handle }) => handle.resize(rows, cols)),
    kill: () => { void open.then(h => h.kill()).catch(() => {}); },
    keepalive() {}, // Native sessions do not use Hearth's vsock heartbeat.
    wait: () => completion,
  };
}
