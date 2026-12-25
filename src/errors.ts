export class HearthError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HearthError";
  }
}

export class VmBootError extends HearthError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "VmBootError";
  }
}

export class ExecError extends HearthError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ExecError";
  }
}

export class TimeoutError extends HearthError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TimeoutError";
  }
}

export class AgentError extends HearthError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgentError";
  }
}

export class ResourceError extends HearthError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ResourceError";
  }
}

/** The checkpoint is durable. Only the original VM's shutdown needs retrying. */
export class SnapshotCleanupError extends ResourceError {
  constructor(readonly snapshotName: string, cause: unknown) {
    super(`Snapshot "${snapshotName}" was saved, but shutdown failed. Retry destroy() on the source VM.`, { cause });
    this.name = "SnapshotCleanupError";
  }
}

export function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

export function isPermissionError(err: unknown): boolean {
  return isNodeError(err) && (err.code === "EACCES" || err.code === "EPERM");
}
