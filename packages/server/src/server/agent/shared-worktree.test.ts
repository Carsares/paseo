import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { readSharedCheckoutPair } from "./shared-worktree.js";

let fixture: string | undefined;
afterEach(async () => {
  if (fixture) await rm(fixture, { recursive: true, force: true });
});

test("resolves a physical worktree through aliases and nested directories, excluding linked worktrees", async () => {
  fixture = await mkdtemp(join(tmpdir(), "paseo-shared-tree-"));
  const root = join(fixture, "main");
  const alias = join(fixture, "alias");
  const nested = join(root, "src");
  const linked = join(fixture, "linked");
  const gitDir = join(root, ".git");
  const linkedGitDir = join(gitDir, "worktrees", "linked");
  await Promise.all([
    mkdir(nested, { recursive: true }),
    mkdir(linked, { recursive: true }),
    mkdir(linkedGitDir, { recursive: true }),
    mkdir(join(gitDir, "objects"), { recursive: true }),
    mkdir(join(gitDir, "refs"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(gitDir, "HEAD"), "ref: refs/heads/main\n"),
    writeFile(join(linkedGitDir, "HEAD"), "ref: refs/heads/linked\n"),
    writeFile(join(linkedGitDir, "commondir"), "../..\n"),
    writeFile(join(linked, ".git"), `gitdir: ${linkedGitDir}\n`),
    symlink(root, alias, "junction"),
  ]);

  expect(await readSharedCheckoutPair(root, root)).toMatchObject({
    tree: { root: await realpath(root) },
  });
  expect(await readSharedCheckoutPair(alias, nested)).toMatchObject({
    directory: await realpath(nested),
    tree: { root: await realpath(root) },
  });
  expect(await readSharedCheckoutPair(linked, linked)).toMatchObject({
    tree: { root: await realpath(linked) },
  });
  expect(await readSharedCheckoutPair(root, linked)).toBeNull();
  expect(await readSharedCheckoutPair(root, fixture)).toBeNull();
});
