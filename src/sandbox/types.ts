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

export interface RuntimeCreateOptions extends RuntimeOptions {
  /** Guest memory in MiB. Flint only applies this when building the base snapshot. Default: 2048. */
  memoryMib?: number;
}

/** Existing callers using CreateOptions always receive a Flint Sandbox. */
export interface CreateOptions extends RuntimeCreateOptions {
  runtime?: "flint";
}
