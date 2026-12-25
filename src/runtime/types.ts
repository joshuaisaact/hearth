import type { SpawnHandle } from "../agent/client.js";
import type { ExecOptions, ExecResult, SpawnOptions } from "../sandbox/types.js";

export type Runtime = "flint" | "microsandbox";
export interface RuntimeOptions {
  runtime?: Runtime;
}

/** Operations supported by both local engines. */
export interface LocalSandbox extends AsyncDisposable {
  readonly runtime: Runtime;
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  spawn(command: string, options?: SpawnOptions): SpawnHandle;
  readFile(path: string): Promise<string>;
  writeFile(path: string, data: string | Buffer): Promise<void>;
  checkpoint(name: string): Promise<string>;
  snapshot(name: string): Promise<string>;
  destroy(): Promise<void>;
}

/** This interface deliberately keeps native SDK types out of Hearth's public declarations. */
export interface MicrosandboxInstance extends LocalSandbox {
  readonly runtime: "microsandbox";
  fork(): Promise<MicrosandboxInstance>;
  attachShell(): Promise<number>;
  uploadFile(hostPath: string, guestPath: string): Promise<void>;
  downloadFile(guestPath: string, hostPath: string): Promise<void>;
}
