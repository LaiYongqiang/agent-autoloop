import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const MAX_STATE_BYTES = 16 * 1024;
export const DEFAULT_STATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type BaselineState = {
  version: 1;
  subject: string;
  account: string;
  objectFingerprint: string;
  coverage: "complete" | "partial";
  baselineRun: string;
  baselineObservedAt: string;
};

function stateFile(stateDir: string, subject: string) {
  const digest = createHash("sha256").update(subject).digest("hex");
  return join(stateDir, `gitcode-state-${digest}.json`);
}

export function readBaselineState(
  stateDir: string | undefined,
  subject: string,
  account: string,
): BaselineState | null {
  if (!stateDir || !isAbsolute(stateDir)) return null;
  const target = stateFile(stateDir, subject);
  try {
    const file = lstatSync(target);
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      file.size > MAX_STATE_BYTES ||
      (process.platform !== "win32" && (file.mode & 0o077) !== 0)
    )
      return null;
    const raw = JSON.parse(readFileSync(target, "utf8")) as Record<string, unknown>;
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      raw.version !== 1 ||
      raw.subject !== subject ||
      raw.account !== account ||
      typeof raw.objectFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(raw.objectFingerprint) ||
      (raw.coverage !== "complete" && raw.coverage !== "partial") ||
      typeof raw.baselineRun !== "string" ||
      !/^[1-9]\d{0,19}$/.test(raw.baselineRun) ||
      typeof raw.baselineObservedAt !== "string" ||
      !Number.isFinite(Date.parse(raw.baselineObservedAt))
    )
      return null;
    return {
      version: 1,
      subject: raw.subject,
      account: raw.account,
      objectFingerprint: raw.objectFingerprint,
      coverage: raw.coverage,
      baselineRun: raw.baselineRun,
      baselineObservedAt: raw.baselineObservedAt,
    };
  } catch {
    return null;
  }
}

export function writeBaselineState(stateDir: string | undefined, state: BaselineState): boolean {
  if (!stateDir || !isAbsolute(stateDir)) return false;
  const raw = JSON.stringify(state);
  if (Buffer.byteLength(raw) > MAX_STATE_BYTES) return false;
  const target = stateFile(stateDir, state.subject);
  const temp = `${target}.tmp-${randomUUID()}`;
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const directory = lstatSync(stateDir);
    if (!directory.isDirectory() || (process.platform !== "win32" && (directory.mode & 0o077) !== 0)) return false;
    writeFileSync(temp, raw, { mode: 0o600, flag: "wx" });
    renameSync(temp, target);
    return true;
  } catch {
    return false;
  } finally {
    try {
      rmSync(temp, { force: true });
    } catch {}
  }
}
