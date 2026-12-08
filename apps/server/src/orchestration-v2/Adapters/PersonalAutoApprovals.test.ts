import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";

import * as Approvals from "./PersonalAutoApprovals.ts";

it("remembers just the exact approval and observes revocation on the next lookup", async () => {
  const root = await mkdtemp(join(tmpdir(), "t3-personal-auto-"));
  try {
    const approval: Approvals.Approval = {
      provider: "codex",
      instance: "personal",
      project: "project-1",
      cwd: root,
      action: "command",
      value: "git status --short",
    };
    assert.equal(await Approvals.has(root, approval), false);
    assert.equal(await Approvals.remember(root, approval), true);
    assert.equal(await Approvals.has(root, approval), true);
    // A separate process with no cached state sees the rule.
    const child = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { has } = await import(process.argv[1]);
         process.stdout.write(String(await has(process.argv[2], JSON.parse(process.argv[3]))));`,
        new URL("./PersonalAutoApprovals.ts", import.meta.url).href,
        root,
        JSON.stringify(approval),
      ],
      { encoding: "utf8" },
    );
    assert.equal(child, "true");

    for (const change of [
      { provider: "claude" as const },
      { instance: "another-account" },
      { project: "another-project" },
      { cwd: join(root, "subdirectory") },
      { action: "read" as const },
      { value: "git status --porcelain" },
    ]) {
      assert.equal(await Approvals.has(root, { ...approval, ...change }), false);
    }
    const rules = join(root, "personal-auto-approvals");
    const [file] = await readdir(rules);
    assert.ok(file);
    await writeFile(join(rules, file), "corrupted");
    assert.equal(await Approvals.has(root, approval), false);
    assert.equal(await Approvals.remember(root, approval), true);
    await rm(join(rules, file));
    assert.equal(await Approvals.has(root, approval), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("rejects compound commands and file paths outside the exact workspace", async () => {
  for (const command of [
    "git status\n",
    "echo x > .env",
    "git status && git push",
    "git status | cat",
    "echo $(pwd)",
    "ENV=x command",
  ]) {
    assert.equal(Approvals.isPlainCommand(command), false, command);
  }
  assert.equal(Approvals.isPlainCommand("git status --short"), true);
  assert.equal(Approvals.isClaudeInspectionCommand("ls -lah"), true);
  assert.equal(Approvals.isClaudeInspectionCommand("ls -lah\n"), false);
  assert.equal(Approvals.isClaudeInspectionCommand("npm run test"), false);

  const root = await realpath(await mkdtemp(join(tmpdir(), "t3-personal-auto-")));
  try {
    const cwd = join(root, "workspace");
    const inside = join(cwd, "README.md");
    const outside = join(root, "other.txt");
    await mkdir(cwd);
    await Promise.all([writeFile(inside, ""), writeFile(outside, "")]);
    assert.equal(await Approvals.equivalentWorkspace(cwd, cwd, root), cwd);
    assert.equal(await Approvals.equivalentWorkspace(cwd, root, root), undefined);
    assert.equal(await Approvals.equivalentWorkspace(cwd, cwd, cwd), undefined);
    assert.equal(await Approvals.workspaceRead(cwd, inside), inside);
    assert.equal(await Approvals.workspaceRead(cwd, outside), undefined);
    assert.equal(await Approvals.workspaceRead(cwd, "README.md"), undefined);
    if (process.platform !== "win32") {
      const shortcut = join(cwd, "shortcut");
      await symlink(outside, shortcut);
      assert.equal(await Approvals.workspaceRead(cwd, shortcut), undefined);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
