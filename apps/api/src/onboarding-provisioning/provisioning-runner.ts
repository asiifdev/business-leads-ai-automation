import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  ProvisioningExecutorForbiddenError,
  type ProvisioningRunner,
  type RunnerExecOptions,
  type RunnerExecResult,
} from "./provisioning.types";
import { validateProvisioningExecutor } from "./provisioning-validator";

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024; // 4 MB cap

/**
 * Executes `invly_provision.py` strictly via `execFile` with `shell: false` and an explicit argument array.
 * Defense-in-depth: re-validates executor path and blocks `setup-invly-client.py` or `--emit-credentials`
 * even if invoked directly outside the dispatcher.
 */
export class SafeChildProcessProvisioningRunner implements ProvisioningRunner {
  constructor(
    private readonly pythonBin: string = "python3",
    private readonly allowedExecutorPaths?: string[],
  ) {}

  async exec(
    executorPath: string,
    args: string[],
    options: RunnerExecOptions = {},
  ): Promise<RunnerExecResult> {
    const safeExecutor = validateProvisioningExecutor(executorPath, this.allowedExecutorPaths);

    for (const arg of args) {
      if (typeof arg !== "string") {
        throw new ProvisioningExecutorForbiddenError("INVALID_RUNNER_ARG", "All runner arguments must be strings");
      }
      if (arg.toLowerCase().includes("setup-invly-client.py")) {
        throw new ProvisioningExecutorForbiddenError(
          "LEGACY_SCRIPT_FORBIDDEN",
          "Legacy script setup-invly-client.py is forbidden in runner arguments",
        );
      }
      if (arg === "--emit-credentials") {
        throw new ProvisioningExecutorForbiddenError(
          "UNSAFE_CREDENTIAL_FLAG",
          "--emit-credentials is forbidden; use --credentials-file with a 0600 file path",
        );
      }
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    try {
      const { stdout, stderr } = await execFileAsync(this.pythonBin, [safeExecutor, ...args], {
        shell: false,
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        env: options.env ? { ...process.env, ...options.env } : process.env,
      });
      return {
        exitCode: 0,
        signal: null,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
        timedOut: false,
      };
    } catch (err) {
      const e = err as {
        code?: number | string;
        signal?: NodeJS.Signals | null;
        killed?: boolean;
        stdout?: string | Buffer;
        stderr?: string | Buffer;
      };
      const exitCode = typeof e.code === "number" ? e.code : null;
      const timedOut = Boolean(e.killed && (e.signal === "SIGTERM" || e.signal === "SIGKILL"));
      return {
        exitCode,
        signal: e.signal ?? null,
        stdout: String(e.stdout ?? ""),
        stderr: String(e.stderr ?? ""),
        timedOut,
      };
    }
  }
}
