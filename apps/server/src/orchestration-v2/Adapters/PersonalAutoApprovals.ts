import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

import type { ProviderApprovalOption } from "@t3tools/contracts";

export const options = [
  { decision: "cancel", label: "Cancel" },
  { decision: "decline", label: "Decline" },
  {
    decision: "acceptInAuto",
    label: "Approve and remember in Auto",
    warning: "Future exact matches in this workspace will run without asking.",
  },
  { decision: "accept", label: "Approve" },
] satisfies ReadonlyArray<ProviderApprovalOption>;

export interface Approval {
  readonly provider: "codex" | "claude";
  readonly instance: string;
  readonly project: string;
  readonly cwd: string;
  readonly action: "command" | "read";
  readonly value: string;
}

import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";

export const isUnmodifiedAuto = (policy: ProviderAdapterV2RuntimePolicy): boolean =>
  policy.runtimeMode === "auto" &&
  policy.interactionMode === "default" &&
  policy.approvalPolicy === undefined &&
  policy.sandboxPolicy === undefined &&
  policy.maxRuntimeMode === undefined &&
  (policy.workspace?.extraRoots.length ?? 0) === 0;

// Deliberately do not infer a reusable shell policy from a command prefix.
export const isPlainCommand = (command: string): boolean =>
  command.length <= 512 &&
  /^[a-zA-Z0-9_./-]+(?: [a-zA-Z0-9_./:@%+=,-]+)*$/.test(command) &&
  command === command.trim();

export const isClaudeInspectionCommand = (command: string): boolean =>
  command === command.trim() &&
  /^(?:pwd(?: -[LP])?|ls(?: -[alhA1]+)?|(?:git|node|npm|pnpm|python3) --version)$/.test(command);

export async function workspaceRead(cwd: string, filePath: string): Promise<string | undefined> {
  if (
    !isAbsolute(cwd) ||
    !isAbsolute(filePath) ||
    filePath.length > 512 ||
    /\p{C}/u.test(filePath)
  ) {
    return undefined;
  }
  try {
    const [root, target] = await Promise.all([realpath(cwd), realpath(filePath)]);
    const child = relative(root, target);
    if (
      target !== filePath ||
      child === "" ||
      child === ".." ||
      child.startsWith(`..${sep}`) ||
      isAbsolute(child) ||
      !(await stat(target)).isFile()
    ) {
      return undefined;
    }
    return target;
  } catch {
    return undefined;
  }
}

export async function equivalentWorkspace(
  cwd: string,
  requestedCwd: string,
  stateDir: string,
): Promise<string | undefined> {
  if (!isAbsolute(cwd) || !isAbsolute(requestedCwd)) return undefined;
  try {
    const [root, requested, state] = await Promise.all([
      realpath(cwd),
      realpath(requestedCwd),
      realpath(stateDir),
    ]);
    const fromWorkspace = relative(root, state);
    // A harness that can edit its workspace must not be able to write its own grants there.
    const stateIsOutside =
      isAbsolute(fromWorkspace) || fromWorkspace === ".." || fromWorkspace.startsWith(`..${sep}`);
    return root === requested && stateIsOutside ? root : undefined;
  } catch {
    return undefined;
  }
}

function record(stateDir: string, approval: Approval) {
  const contents =
    JSON.stringify({
      version: 1,
      provider: approval.provider,
      instance: approval.instance,
      project: approval.project,
      cwd: approval.cwd,
      action: approval.action,
      value: approval.value,
    }) + "\n";
  const directory = join(stateDir, "personal-auto-approvals");
  const file = join(directory, createHash("sha256").update(contents).digest("hex") + ".json");
  return { directory, file, contents };
}

export async function has(stateDir: string, approval: Approval): Promise<boolean> {
  const { file, contents } = record(stateDir, approval);
  try {
    return (await readFile(file, "utf8")) === contents;
  } catch {
    return false;
  }
}

export async function remember(stateDir: string, approval: Approval): Promise<boolean> {
  const { directory, file, contents } = record(stateDir, approval);
  // One file per exact rule gives concurrent approvals independent atomic writes.
  const temporary = join(directory, randomUUID() + ".tmp");
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, contents, { flag: "wx", mode: 0o600, flush: true });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    return true;
  } catch {
    return false;
  }
}
