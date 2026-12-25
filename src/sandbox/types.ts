import type { RuntimeOptions } from "../runtime/types.js";

export interface SnapshotInfo {
  id: string;
  createdAt: string;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CommandOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeout?: number;
}

export type ExecOptions = CommandOptions;

export interface SpawnOptions extends CommandOptions {
  interactive?: boolean;
  cols?: number;
  rows?: number;
}

export interface CreateOptions extends RuntimeOptions {
  /** Guest memory in MiB. Flint only applies this when building the base snapshot. Default: 2048. */
  memoryMib?: number;
}
