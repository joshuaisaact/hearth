import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { CreateOptions, MicrosandboxInstance, Runtime } from "../index.js";
import { Sandbox } from "../sandbox/sandbox.js";
import { parseShellOptions } from "../cli/shell-options.js";
import { shellCommand } from "../cli/shell.js";

const fake = vi.hoisted(() => {
  const config = vi.fn().mockResolvedValue({ kind: "local", spec: { network: { enabled: false } } });
  const vm = {
    snapshotWith: vi.fn(), destroy: vi.fn(), execStreamWith: vi.fn(), config,
    attach: vi.fn(), execWith: vi.fn(), fork: vi.fn(),
  };
  const seed = { config, destroy: vi.fn(), snapshotWith: vi.fn() };
  const builder = {
    image: vi.fn().mockReturnThis(), memory: vi.fn().mockReturnThis(),
    cpus: vi.fn().mockReturnThis(), disableNetwork: vi.fn().mockReturnThis(),
    name: vi.fn().mockReturnThis(), cowMemory: vi.fn().mockReturnThis(),
    create: vi.fn().mockResolvedValue(seed),
  };
  const checkpoint = {
    reference: "", referenceKind: "path", scope: "full",
    state: vi.fn().mockResolvedValue({ kind: "checkpoint", checkpointId: "test" }),
    spawnSandboxWith: vi.fn(configure => { configure(builder); return vm; }),
  };
  seed.snapshotWith.mockResolvedValue({ checkpoint });
  const saved = { getCheckpoint: vi.fn().mockResolvedValue(checkpoint) };
  const snapshots = { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(saved) };
  const sandboxes = { builder: vi.fn(() => builder) };
  return { vm, seed, checkpoint, builder, sandboxes, snapshots, saved };
});
vi.mock("microsandbox", () => ({
  LocalContext: class { sandboxes = fake.sandboxes; snapshots = fake.snapshots; },
  SnapshotAlreadyExistsError: class extends Error {},
}));

const options = { runtime: "microsandbox" } as const;
beforeAll(async () => {
  fake.checkpoint.reference = await mkdtemp(join(tmpdir(), "hearth-unit-"));
  await mkdir(join(fake.checkpoint.reference, "checkpoint"));
});
afterAll(async () => {
  await rm(fake.checkpoint.reference, { recursive: true, force: true });
});
async function manifest(overrides = {}) {
  await writeFile(join(fake.checkpoint.reference, "checkpoint", "checkpoint.json"), JSON.stringify({
    checkpoint_id: "test", resources: [{ kind: "disk" }], devices: [{ device_type: 2 }],
    geometry: { memory_mib: 2048, vcpus: 2 }, ...overrides,
  }));
}
beforeEach(async () => {
  vi.clearAllMocks();
  fake.vm.destroy.mockResolvedValue(undefined);
  await manifest();
});

describe("runtime selection", () => {
  it("keeps typed and optional Flint options compatible with the SDK", () => {
    const opts: CreateOptions = { memoryMib: 512 };
    const typed = () => Sandbox.create(opts);
    const optional = (options?: CreateOptions) => Sandbox.create(options);
    const explicit = () => Sandbox.create({ runtime: "microsandbox" });
    const dynamic = (runtime: Runtime) => Sandbox.create({ runtime });

    expectTypeOf(typed).returns.toEqualTypeOf<Promise<Sandbox>>();
    expectTypeOf(optional).returns.toEqualTypeOf<Promise<Sandbox>>();
    expectTypeOf(explicit).returns.toEqualTypeOf<Promise<MicrosandboxInstance>>();
    expectTypeOf(dynamic).returns.toEqualTypeOf<Promise<Sandbox | MicrosandboxInstance>>();
  });

  it("defaults to Flint with synchronous snapshot listing", () => {
    expect(parseShellOptions(["dev"])).toEqual({ runtime: "flint", snapshotName: "dev" });
    expect(Array.isArray(Sandbox.listSnapshots())).toBe(true);
    expect(fake.sandboxes.builder).not.toHaveBeenCalled();
  });

  it("accepts the runtime before or after a snapshot", () => {
    expect(parseShellOptions(["dev", "--runtime=microsandbox"])).toEqual(
      parseShellOptions(["--runtime", "microsandbox", "dev"]));
    expect(parseShellOptions(["--runtime", "microsandbox"]).runtime).toBe("microsandbox");
  });

  it("allows flag-like snapshot names only after the separator", () => {
    expect(parseShellOptions(["--", "--dev"])).toEqual({ runtime: "flint", snapshotName: "--dev" });
    expect(parseShellOptions(["--runtime=microsandbox", "--", "--runtime"])).toEqual({
      runtime: "microsandbox", snapshotName: "--runtime",
    });
    expect(() => parseShellOptions(["--dev"])).toThrow("Usage");
    expect(() => parseShellOptions(["--", "one", "two"])).toThrow("Usage");
  });

  it("rejects malformed flags and unsupported SDK runtimes", async () => {
    for (const args of [["--runtime"], ["--runtime=nope"], ["--runtime=flint", "--runtime=flint"], ["a", "b"]]) {
      expect(() => parseShellOptions(args)).toThrow();
    }
    // @ts-expect-error also reject untyped JS callers
    await expect(Sandbox.create({ runtime: "typo" })).rejects.toThrow("Unknown Hearth runtime");
  });

  it("validates before loading the native package", async () => {
    await expect(Sandbox.create({ ...options, memoryMib: -1 })).rejects.toThrow("memoryMib");
    for (const name of ["", "../other", "group:checkpoint", "/tmp/archive"]) {
      await expect(Sandbox.fromSnapshot(name, options)).rejects.toThrow("Invalid snapshot");
      await expect(Sandbox.deleteSnapshot(name, options)).rejects.toThrow("Invalid snapshot");
    }
  });
});

describe.skipIf(Number(process.versions.node.split(".")[0]) < 22)("Microsandbox adapter", () => {
  it("requests a local offline guest and idempotent disposal", async () => {
    await manifest({ geometry: { memory_mib: 512, vcpus: 2 } });
    const vm = await Sandbox.create({ ...options, memoryMib: 512 });
    expect(fake.seed.destroy).toHaveBeenCalledOnce();
    expect(fake.seed.snapshotWith).toHaveBeenCalledOnce();
    expect(vm.runtime).toBe("microsandbox");
    expect(fake.builder.disableNetwork).toHaveBeenCalledOnce();
    expect(fake.builder.memory).toHaveBeenCalledWith(512);
    await Promise.all([vm.destroy(), vm.destroy()]);
    expect(fake.vm.destroy).toHaveBeenCalledOnce();
    await expect(vm.exec("true")).rejects.toThrow("destroyed");
  });

  it("captures full state and restores a named checkpoint with private memory", async () => {
    const capture = { initialCheckpoint: vi.fn().mockReturnThis(), full: vi.fn() };
    fake.vm.snapshotWith.mockImplementationOnce((_, configure) => configure(capture));
    const vm = await Sandbox.create(options);
    expect(await vm.checkpoint("dev")).toBe("dev");
    expect(capture.initialCheckpoint).toHaveBeenCalledWith("saved");
    expect(capture.full).toHaveBeenCalledOnce();
    expect(fake.vm.destroy).not.toHaveBeenCalled();
    await Sandbox.fromSnapshot("dev", options);
    expect(fake.snapshots.get).toHaveBeenCalledWith("hearth-dev");
    expect(fake.saved.getCheckpoint).toHaveBeenCalledWith("saved");
    expect(fake.builder.disableNetwork).toHaveBeenCalledOnce();
    expect(fake.builder.cowMemory).toHaveBeenCalledTimes(2);
  });

  it("shares preparation across concurrent creates and reuses a cached base", async () => {
    await Promise.all([Sandbox.create(options), Sandbox.create(options)]);
    const key = fake.seed.snapshotWith.mock.calls[0][0];
    fake.snapshots.list.mockResolvedValueOnce([{ name: key, ...fake.saved }]);
    await Sandbox.create(options);
    expect(fake.seed.snapshotWith).toHaveBeenCalledOnce();
    expect(fake.checkpoint.spawnSandboxWith).toHaveBeenCalledTimes(3);
    expect(fake.builder.create).toHaveBeenCalledOnce();
  });

  it("opens the winning base if another process publishes it first", async () => {
    const { SnapshotAlreadyExistsError } = await import("microsandbox");
    fake.seed.snapshotWith.mockImplementationOnce(async key => {
      fake.snapshots.list.mockResolvedValueOnce([{ name: key, ...fake.saved }]);
      throw new SnapshotAlreadyExistsError("base already exists");
    });
    await Sandbox.create(options);
    expect(fake.seed.destroy).toHaveBeenCalledOnce();
    expect(fake.saved.getCheckpoint).toHaveBeenCalledWith("saved");
    expect(fake.checkpoint.spawnSandboxWith).toHaveBeenCalledOnce();
  });

  it("never caches a seed with networking enabled", async () => {
    fake.seed.config.mockResolvedValueOnce({ kind: "local", spec: { network: { enabled: true } } });
    await expect(Sandbox.create(options)).rejects.toThrow("offline");
    expect(fake.seed.destroy).toHaveBeenCalledOnce();
    expect(fake.seed.snapshotWith).not.toHaveBeenCalled();
  });

  it("cleans up a failed seed and allows another preparation", async () => {
    fake.seed.snapshotWith.mockRejectedValueOnce(new Error("disk full"));
    await expect(Sandbox.create(options)).rejects.toThrow("disk full");
    expect(fake.seed.destroy).toHaveBeenCalledOnce();
    await Sandbox.create(options);
    expect(fake.builder.create).toHaveBeenCalledTimes(2);
  });

  it("rejects network devices, missing metadata and mismatched checkpoints before restore", async () => {
    for (const invalid of [
      { resources: [{ kind: "network" }] }, { devices: [{ device_type: 1 }] },
      { resources: [] }, { devices: null }, { checkpoint_id: "other" },
    ]) {
      await manifest(invalid);
      await expect(Sandbox.fromSnapshot("dev", options)).rejects.toThrow("offline");
    }
    await manifest({ geometry: { memory_mib: 512, vcpus: 2 } });
    await expect(Sandbox.create(options)).rejects.toThrow("hardware");
    expect(fake.checkpoint.spawnSandboxWith).not.toHaveBeenCalled();
  });

  it("uses native fork with no inherited resources or temporary snapshots", async () => {
    const vm = await Sandbox.create(options);
    fake.vm.fork.mockResolvedValueOnce(fake.vm).mockRejectedValueOnce(new Error("denied"));
    await vm.fork();
    expect(fake.vm.fork).toHaveBeenCalledWith(expect.stringMatching(/^hearth-/));
    await expect(vm.fork()).rejects.toThrow("denied");
    expect(fake.vm.snapshotWith).not.toHaveBeenCalled();
    expect(fake.vm.destroy).not.toHaveBeenCalled();
  });

  it("destroys unverified restores and children without closing the parent", async () => {
    const vm = await Sandbox.create(options);
    const child = { config: vi.fn().mockResolvedValue({ kind: "local", spec: {} }), destroy: vi.fn() };
    fake.vm.fork.mockResolvedValueOnce(child);
    await expect(vm.fork()).rejects.toThrow("offline");
    expect(child.destroy).toHaveBeenCalledOnce();
    expect(fake.vm.destroy).not.toHaveBeenCalled();
    fake.vm.config.mockResolvedValueOnce({ kind: "local", spec: { network: { enabled: true } } });
    await expect(Sandbox.fromSnapshot("dev", options)).rejects.toThrow("offline");
    expect(fake.vm.destroy).toHaveBeenCalledOnce();
  });

  it("retains the original on failed save and permits retry after failed destroy", async () => {
    const vm = await Sandbox.create(options);
    fake.vm.snapshotWith.mockRejectedValueOnce(new Error("duplicate"));
    await expect(vm.snapshot("dev")).rejects.toThrow("duplicate");
    expect(fake.vm.destroy).not.toHaveBeenCalled();
    fake.vm.destroy.mockRejectedValueOnce(new Error("busy"));
    await expect(vm.destroy()).rejects.toThrow("busy");
    await vm.destroy();
    expect(fake.vm.destroy).toHaveBeenCalledTimes(2);
  });

  it("reports a saved checkpoint separately from failed shutdown", async () => {
    const vm = await Sandbox.create(options);
    const cause = new Error("busy");
    fake.vm.destroy.mockRejectedValueOnce(cause);
    await expect(vm.snapshot("ready")).rejects.toMatchObject({
      name: "SnapshotCleanupError", snapshotName: "ready", cause,
    });
    await vm.destroy();
    expect(fake.vm.snapshotWith).toHaveBeenCalledOnce();
    expect(fake.vm.destroy).toHaveBeenCalledTimes(2);
  });

  it("resizes during a blocked write and surfaces its failure after exit", async () => {
    let exit!: () => void;
    const exited = new Promise<void>(resolve => { exit = resolve; });
    let failWrite!: (error: Error) => void;
    const write = vi.fn(() => new Promise<void>((_, reject) => { failWrite = reject; }));
    const resize = vi.fn();
    const wait = vi.fn(async () => ({ code: 0 }));
    fake.vm.execStreamWith.mockResolvedValueOnce({
      resize, wait, takeStdin: async () => ({ write }), kill: vi.fn(),
      async *[Symbol.asyncIterator]() { await exited; },
    });
    const handle = (await Sandbox.create(options)).spawn("sleep 1", { interactive: true });
    handle.stdin.write("data");
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    handle.resize(100, 30);
    await vi.waitFor(() => expect(resize).toHaveBeenCalledWith(30, 100));
    exit();
    await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
    failWrite(new Error("stdin closed"));
    await expect(handle.wait()).rejects.toThrow("stdin closed");
  });

  it("streams split UTF-8 and queues stdin and resize before process startup", async () => {
    let finish!: () => void;
    const eof = new Promise<void>(resolve => { finish = resolve; });
    const sink = { write: vi.fn(), close: vi.fn(finish) };
    const process = {
      resize: vi.fn(), takeStdin: async () => sink, wait: async () => ({ code: 7 }),
      async *[Symbol.asyncIterator]() {
        await eof;
        yield { kind: "stdout", data: Buffer.from([0xc3]) };
        yield { kind: "stdout", data: Buffer.from([0xa9]) };
        yield { kind: "stderr", data: Buffer.from("err") };
      },
    };
    fake.vm.execStreamWith.mockResolvedValueOnce(process);
    const handle = (await Sandbox.create(options)).spawn("cat", { interactive: true });
    const stdout = vi.fn(), stderr = vi.fn();
    handle.stdout.on("data", stdout);
    handle.stderr.on("data", stderr);
    handle.stdin.write("hello");
    handle.resize(100, 30);
    handle.stdin.close();
    expect(await handle.wait()).toEqual({ exitCode: 7 });
    expect(stdout).toHaveBeenCalledWith("é");
    expect(stderr).toHaveBeenCalledWith("err");
    expect(sink.close).toHaveBeenCalledOnce();
    expect(sink.write).toHaveBeenCalledWith("hello");
    expect(process.resize).toHaveBeenLastCalledWith(30, 100);
  });

  it("refuses to redirect a remote shell to a local VM", async () => {
    vi.stubEnv("HEARTH_HOST", "remote.example");
    try {
      await expect(shellCommand(["--runtime", "microsandbox"])).rejects.toThrow("local");
      expect(fake.sandboxes.builder).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("destroys the VM on SIGTERM even if attach never settles", async () => {
    vi.stubEnv("HEARTH_HOST", "");
    const previousExit = process.exitCode;
    const original = process.listeners("SIGTERM");
    const interrupts = process.listeners("SIGINT");
    try {
      fake.vm.attach.mockReturnValueOnce(new Promise(() => {}));
      const shell = shellCommand(["--runtime", "microsandbox"]);
      await vi.waitFor(() => expect(fake.vm.attach).toHaveBeenCalledOnce());
      // Invoke only the shell's handler, leaving the test runner's signals alone.
      const terminate = process.listeners("SIGTERM").find(fn => !original.includes(fn));
      expect(terminate).toBeDefined();
      terminate!("SIGTERM");
      await shell;
      expect(fake.vm.destroy).toHaveBeenCalledOnce();
      expect(process.exitCode).toBe(143);
      expect(process.listeners("SIGTERM")).toEqual(original);
      expect(process.listeners("SIGINT")).toEqual(interrupts);
    } finally {
      process.exitCode = previousExit;
      vi.unstubAllEnvs();
    }
  });

  it("cleans up after a failed shell attachment", async () => {
    vi.stubEnv("HEARTH_HOST", "");
    try {
      fake.vm.attach.mockRejectedValueOnce(new Error("no tty"));
      await expect(shellCommand(["--runtime", "microsandbox"])).rejects.toThrow("no tty");
      expect(fake.vm.destroy).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
