import { spawn } from "node:child_process";
import { constants } from "node:os";
import type { Readable } from "node:stream";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail, type ExecOptions, type ExecResult } from "@earendil-works/pi-coding-agent";

export type CapturedResult = Pick<ExecResult, "stdout" | "stderr" | "code" | "killed"> & { stdoutTruncated?: boolean; stderrTruncated?: boolean };
export type Run = (cmd: string, args: string[], options?: ExecOptions & { tail?: boolean; env?: NodeJS.ProcessEnv }) => Promise<CapturedResult>;

const CAPTURE_BYTES = 1024 * 1024;

// Pi 1.1's exec buffers both streams in full. Drain both, but retain at most
// one bounded buffer per stream (a ring when the most recent output matters).
function capture(stream: Readable, tail: boolean) {
  let data: Buffer | undefined;
  let offset = 0;
  let size = 0;
  let truncated = false;
  stream.on("data", (chunk: Buffer) => {
    data ??= Buffer.allocUnsafe(CAPTURE_BYTES);
    truncated ||= size + chunk.length > CAPTURE_BYTES;
    if (tail) chunk = chunk.subarray(-CAPTURE_BYTES);
    const written = chunk.copy(data, offset);
    if (tail) chunk.copy(data, 0, written);
    offset = tail ? (offset + chunk.length) % CAPTURE_BYTES : offset + written;
    size = Math.min(size + chunk.length, CAPTURE_BYTES);
  });
  return (cutoff: boolean) => ({
    text: !data ? "" : tail && size === CAPTURE_BYTES && offset
      ? Buffer.concat([data.subarray(offset), data.subarray(0, offset)]).toString()
      : data.toString("utf8", 0, size),
    truncated: truncated || (cutoff && !stream.readableEnded),
  });
}

export const boundedExec: Run = (cmd, args, { cwd, env, signal, timeout, tail = false } = {}) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve({ stdout: "", stderr: "", code: 0, killed: true });
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = capture(child.stdout, tail);
    const stderr = capture(child.stderr, true);
    let killed = false;
    let cutoff = false;
    let spawnError = "";
    let force: NodeJS.Timeout | undefined;
    let drain: NodeJS.Timeout | undefined;
    const stop = () => {
      if (killed) return;
      killed = true;
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      force = setTimeout(() => child.kill("SIGKILL"), 1_000);
    };
    signal?.addEventListener("abort", stop, { once: true });
    const deadline = timeout && timeout > 0 ? setTimeout(stop, timeout) : undefined;
    child.once("error", (error) => { spawnError = error.message; });
    child.once("exit", () => {
      clearTimeout(force);
      // Do not wait indefinitely when descendants inherit a pipe.
      drain = setTimeout(() => {
        cutoff = true;
        child.stdout.destroy();
        child.stderr.destroy();
      }, 100);
    });
    child.once("close", (code, terminatedBy) => {
      clearTimeout(force);
      clearTimeout(drain);
      clearTimeout(deadline);
      signal?.removeEventListener("abort", stop);
      const out = stdout(cutoff), err = stderr(cutoff);
      resolve({
        stdout: out.text, stderr: spawnError || err.text,
        code: code ?? (terminatedBy ? 128 + constants.signals[terminatedBy] : 1), killed,
        stdoutTruncated: out.truncated, stderrTruncated: err.truncated,
      });
    });
  });

export function execFailure(result: CapturedResult): string | undefined {
  if (result.killed) return "timed out or was aborted";
  if (result.code !== 0) return `failed (exit ${result.code})`;
}

export function previewOutput(text: string, capturedPartially = false): string {
  const marker = "[output truncated]";
  const preview = truncateTail(text, { maxBytes: DEFAULT_MAX_BYTES - marker.length - 1, maxLines: DEFAULT_MAX_LINES - 1 });
  return preview.truncated || capturedPartially
    ? `${marker}${preview.content ? `\n${preview.content}` : ""}`
    : text;
}

export function errorDetail(result: CapturedResult): string {
  const detail = previewOutput((result.stderr || result.stdout).trim(), result.stdoutTruncated || result.stderrTruncated);
  return detail ? `: ${detail}` : "";
}
