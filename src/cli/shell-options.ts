import type { Runtime } from "../runtime/types.js";

export function parseShellOptions(args: string[]): { runtime: Runtime; snapshotName?: string } {
  let runtime: Runtime | undefined;
  let snapshotName: string | undefined;
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!positional && arg === "--") {
      positional = true;
    } else if (!positional && (arg === "--runtime" || arg.startsWith("--runtime="))) {
      const value = arg === "--runtime" ? args[++i] : arg.slice("--runtime=".length);
      if (runtime || (value !== "microsandbox" && value !== "flint")) {
        throw new Error("Specify --runtime once with flint or microsandbox");
      }
      runtime = value;
    } else if ((!positional && arg.startsWith("--")) || snapshotName !== undefined) {
      throw new Error("Usage: hearth shell [--runtime flint|microsandbox] [--] [snapshot]");
    } else {
      snapshotName = arg;
    }
  }
  return { runtime: runtime ?? "flint", snapshotName };
}
