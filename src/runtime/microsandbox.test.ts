import { beforeEach, describe, expect, it, vi } from "vitest";
import { Sandbox } from "../sandbox/sandbox.js";
import { parseShellOptions } from "../cli/shell-options.js";
import { shellCommand } from "../cli/shell.js";

const fake = vi.hoisted(() => {
  const vm = {
    snapshotWith: vi.fn(), destroy: vi.fn(), execStreamWith: vi.fn(),
    attach: vi.fn(), execWith: vi.fn(),
  };
  const builder = {
    image: vi.fn().mockReturnThis(), memory: vi.fn().mockReturnThis(),
    cpus: vi.fn().mockReturnThis(), disableNetwork: vi.fn().mockReturnThis(),
    name: vi.fn().mockReturnThis(), cowMemory: vi.fn().mockReturnThis(),
    create: vi.fn().mockResolvedValue(vm), restore: vi.fn().mockResolvedValue(vm),
  };
  const sandboxes = { builder: vi.fn(() => builder), restore: vi.fn(() => builder) };
  return { vm, builder, sandboxes };
});
vi.mock("microsandbox", () => ({
  LocalContext: class { sandboxes = fake.sandboxes; },
}));

const options = { runtime: "microsandbox" } as const;
beforeEach(() => {
  vi.clearAllMocks();
  fake.vm.destroy.mockResolvedValue(undefined);
});

describe("runtime selection", () => {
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
    const vm = await Sandbox.create({ ...options, memoryMib: 512 });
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
    expect(fake.sandboxes.restore).toHaveBeenCalledWith("hearth-dev:saved");
    expect(fake.builder.disableNetwork).toHaveBeenCalledTimes(2);
    expect(fake.builder.cowMemory).toHaveBeenCalledOnce();
  });

  it("removes the temporary checkpoint if a fork cannot start", async () => {
    const vm = await Sandbox.create(options);
    const remove = vi.fn();
    const spawnSandboxWith = vi.fn().mockRejectedValue(new Error("restore failed"));
    fake.vm.snapshotWith.mockResolvedValueOnce({ snapshot: { remove }, checkpoint: { spawnSandboxWith } });
    await expect(vm.fork()).rejects.toThrow("restore failed");
    expect(remove).toHaveBeenCalledOnce();
    expect(fake.vm.destroy).not.toHaveBeenCalled();
  });

  it("disposes of the child if temporary checkpoint cleanup fails", async () => {
    const vm = await Sandbox.create(options);
    const child = { destroy: vi.fn() };
    const remove = vi.fn().mockRejectedValue(new Error("busy"));
    const spawnSandboxWith = vi.fn(configure => {
      configure(fake.builder);
      return child;
    });
    fake.vm.snapshotWith.mockResolvedValueOnce({ snapshot: { remove }, checkpoint: { spawnSandboxWith } });
    await expect(vm.fork()).rejects.toThrow("busy");
    expect(fake.builder.disableNetwork).toHaveBeenCalledTimes(2);
    expect(fake.builder.cowMemory).toHaveBeenCalledOnce();
    expect(child.destroy).toHaveBeenCalledWith({ force: true });
    expect(fake.vm.destroy).not.toHaveBeenCalled();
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
