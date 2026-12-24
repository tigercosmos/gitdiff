import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  captureMessages,
  commit,
  git,
  makeRepo,
  realRepoPath,
  settle,
  withTypedQuickPick,
  withWarningResponse,
} from './helpers';
import { filterFiles } from '../../../src/changedFilesProvider';
import type { GitDiffExports } from '../../../src/extension';

async function getApi(): Promise<GitDiffExports> {
  const ext = vscode.extensions.getExtension('tigercosmos.gitdiff');
  assert.ok(ext, 'extension not found');
  if (!ext!.isActive) {
    await ext!.activate();
  }
  return ext!.exports as GitDiffExports;
}

describe('changedFiles provider (e2e)', function () {
  this.timeout(30000);

  it('exports the provider via extension API', async () => {
    const api = await getApi();
    assert.ok(api.changedFiles, 'changedFiles provider must be exposed');
    assert.strictEqual(typeof api.changedFiles.setTarget, 'function');
    assert.strictEqual(typeof api.changedFiles.refresh, 'function');
    assert.strictEqual(typeof api.changedFiles.getAllFiles, 'function');
  });

  it('opens every listed file in one multi-file diff tab when opted in', async function () {
    const api = await getApi();
    const config = vscode.workspace.getConfiguration('gitdiff');
    await config.update('openAllChanges.enabled', true, vscode.ConfigurationTarget.Global);
    const root = makeRepo();
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(root, 'gone.ts'), 'export const g = 1;\n');
    fs.writeFileSync(path.join(root, 'blob.bin'), Buffer.from([0, 1, 2, 255, 0, 7]));
    commit(root, 'baseline');
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 99;\n');
    fs.unlinkSync(path.join(root, 'gone.ts'));
    fs.writeFileSync(path.join(root, 'new.md'), 'untracked doc\n');
    fs.writeFileSync(path.join(root, 'blob.bin'), Buffer.from([0, 9, 9, 255]));
    const headFull = git(root, ['rev-parse', 'HEAD']).trim();

    await api.changedFiles.setTarget(
      { ref: headFull, display: headFull.slice(0, 8) },
      fs.realpathSync.native(root),
    );
    await settle(50);
    assert.strictEqual(api.changedFiles.getAllFiles().length, 4);

    await vscode.commands.executeCommand('gitdiff.changedFiles.openAll');
    await settle(200);

    const label = `All changes (vs ${headFull.slice(0, 8)})`;
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs);
    const tab = tabs.find((t) => t.label.startsWith(label));
    try {
      assert.ok(tab, `expected a multi-file diff tab, got: ${tabs.map((t) => t.label).join(' | ')}`);
      const textDiffs = (tab!.input as { textDiffs?: { original?: vscode.Uri }[] }).textDiffs;
      assert.ok(Array.isArray(textDiffs), 'tab input should be a multi-diff');
      // The tab reports only two-sided entries as text diffs: a.ts (modified).
      // gone.ts / new.md are one-sided, and blob.bin — two-sided — must have
      // been skipped as binary, or it would be listed here too.
      assert.deepStrictEqual(
        textDiffs!.map((d) => d.original?.query && new URLSearchParams(d.original.query).get('rel')),
        ['a.ts'],
      );

      // Clear Comparison Target closes it like any other GitDiff tab.
      await vscode.commands.executeCommand('gitdiff.changedFiles.clearTarget');
      await settle(200);
      const after = vscode.window.tabGroups.all.flatMap((g) => g.tabs);
      assert.ok(!after.some((t) => t.label.startsWith(label)), 'multi-diff tab should be closed');
    } finally {
      await config.update('openAllChanges.enabled', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  it('opens workspace paths, not physical ones, when a symlink leads to the repo', async function () {
    const api = await getApi();
    const root = makeRepo();
    fs.mkdirSync(path.join(root, 'pkg'));
    fs.writeFileSync(path.join(root, 'pkg', 'a.ts'), 'export const a = 1;\n');
    commit(root, 'baseline');
    fs.writeFileSync(path.join(root, 'pkg', 'a.ts'), 'export const a = 2;\n');
    const link = `${root}-link`;
    try {
      fs.symlinkSync(path.join(root, 'pkg'), link, 'junction');
    } catch {
      this.skip();
    }
    const headFull = git(root, ['rev-parse', 'HEAD']).trim();
    // Replace getWorkspaceFolder/workspaceFolders rather than adding a folder:
    // changing the first folder restarts the extension host mid-test.
    const folder = { uri: vscode.Uri.file(link), name: 'link', index: 0 };
    const own = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders');
    if (!own?.configurable) this.skip();
    Object.defineProperty(vscode.workspace, 'workspaceFolders', { configurable: true, get: () => [folder] });
    try {
      const shown = vscode.Uri.file(path.join(link, 'a.ts')).toString();
      await api.changedFiles.setTarget({ ref: headFull, display: 'HEAD' }, realRepoPath(root));
      await settle(50);
      const [file] = api.changedFiles.getAllFiles();
      await vscode.commands.executeCommand('gitdiff.changedFiles.openFile', file);
      await settle(200);
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input as vscode.TabInputTextDiff;
      assert.strictEqual(input.modified.toString(), shown);

      await vscode.commands.executeCommand('gitdiff.changedFiles.openAll');
      await settle(200);
      const multi = vscode.window.tabGroups.activeTabGroup.activeTab?.input as unknown as {
        textDiffs?: { modified: vscode.Uri }[];
      };
      assert.deepStrictEqual(multi.textDiffs?.map((d) => d.modified.toString()), [shown]);
    } finally {
      Object.defineProperty(vscode.workspace, 'workspaceFolders', own!);
      await api.changedFiles.clearTarget();
    }
  });

  it('clears a multi-file diff tab that holds only one-sided entries', async () => {
    const api = await getApi();
    const config = vscode.workspace.getConfiguration('gitdiff');
    await config.update('openAllChanges.enabled', true, vscode.ConfigurationTarget.Global);
    try {
      const root = makeRepo();
      fs.writeFileSync(path.join(root, 'gone.ts'), 'export const g = 1;\n');
      commit(root, 'baseline');
      fs.unlinkSync(path.join(root, 'gone.ts'));
      fs.writeFileSync(path.join(root, 'new.md'), 'untracked doc\n');
      const headFull = git(root, ['rev-parse', 'HEAD']).trim();
      await api.changedFiles.setTarget(
        { ref: headFull, display: headFull.slice(0, 8) },
        fs.realpathSync.native(root),
      );
      await settle(50);

      await vscode.commands.executeCommand('gitdiff.changedFiles.openAll');
      await settle(200);
      const label = `All changes (vs ${headFull.slice(0, 8)})`;
      const open = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs);
      assert.ok(open().some((t) => t.label.startsWith(label)), 'multi-diff tab should open');

      await vscode.commands.executeCommand('gitdiff.changedFiles.clearTarget');
      await settle(200);
      assert.ok(!open().some((t) => t.label.startsWith(label)), 'multi-diff tab should be closed');
    } finally {
      await config.update('openAllChanges.enabled', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  it('lists working-tree changes against a target after setTarget', async () => {
    const api = await getApi();
    const root = makeRepo();
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(root, 'b.ts'), 'export const b = 2;\n');
    commit(root, 'baseline');
    // Working-tree changes.
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 99;\n');
    fs.writeFileSync(path.join(root, 'c.md'), 'untracked doc\n');
    const headFull = git(root, ['rev-parse', 'HEAD']).trim();

    await api.changedFiles.setTarget(
      { ref: headFull, display: headFull.slice(0, 8) },
      fs.realpathSync.native(root),
    );
    await settle(50);

    const files = api.changedFiles.getAllFiles();
    const byPath = new Map(files.map((f) => [f.relPath, f.status]));
    assert.strictEqual(byPath.get('a.ts'), 'M');
    assert.strictEqual(byPath.get('c.md'), '?');
    assert.ok(!byPath.has('b.ts'));

    await api.changedFiles.clearTarget();
  });

  it('excludes files inside a sibling worktree nested in the main repo', async () => {
    const api = await getApi();
    const root = makeRepo();
    fs.writeFileSync(path.join(root, 'main.ts'), 'main\n');
    commit(root, 'baseline');
    // Create a linked worktree at root/wt-feature pointing at a new branch.
    git(root, ['branch', 'feature']);
    git(root, ['worktree', 'add', '-q', path.join(root, 'wt-feature'), 'feature']);
    // Touch files in BOTH worktrees.
    fs.writeFileSync(path.join(root, 'main.ts'), 'main changed\n');
    fs.writeFileSync(path.join(root, 'wt-feature', 'inside.txt'), 'wt-only\n');
    // Also an untracked file in the main worktree.
    fs.writeFileSync(path.join(root, 'untracked-main.txt'), 'main-untracked\n');
    const headFull = git(root, ['rev-parse', 'HEAD']).trim();

    await api.changedFiles.setTarget(
      { ref: headFull, display: headFull.slice(0, 8) },
      fs.realpathSync.native(root),
    );
    await settle(50);

    const files = api.changedFiles.getAllFiles();
    const paths = files.map((f) => f.relPath);
    assert.ok(paths.includes('main.ts'), 'main.ts must be listed');
    assert.ok(
      paths.includes('untracked-main.txt'),
      'main-worktree untracked file must be listed',
    );
    // The sibling worktree's untracked file must NOT appear.
    assert.ok(
      !paths.some((p) => p.startsWith('wt-feature/')),
      `nested worktree files should be excluded, got ${JSON.stringify(paths)}`,
    );

    await api.changedFiles.clearTarget();
  });

  it('filterFiles narrows the list by search content (literal, case-insensitive default)', async () => {
    const api = await getApi();
    const root = makeRepo();
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const TARGET = 1;\n');
    fs.writeFileSync(path.join(root, 'b.ts'), 'export const other = 2;\n');
    fs.writeFileSync(path.join(root, 'c.ts'), 'target appears in this comment\n');
    commit(root, 'init');
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const TARGET = 99;\n');
    fs.writeFileSync(path.join(root, 'b.ts'), 'export const other = 22;\n');
    fs.writeFileSync(path.join(root, 'c.ts'), 'target appears here too\n');
    const headFull = git(root, ['rev-parse', 'HEAD']).trim();

    await api.changedFiles.setTarget(
      { ref: headFull, display: headFull.slice(0, 8) },
      fs.realpathSync.native(root),
    );
    await settle(50);
    const files = api.changedFiles.getAllFiles();

    const all = await filterFiles(files, {
      search: 'target',
      include: '',
      exclude: '',
      matchCase: false,
      matchWholeWord: false,
      useRegex: false,
    });
    const matched = all.files.map((f) => f.relPath).sort();
    assert.deepStrictEqual(matched, ['a.ts', 'c.ts']);

    const sensitive = await filterFiles(files, {
      search: 'target',
      include: '',
      exclude: '',
      matchCase: true,
      matchWholeWord: false,
      useRegex: false,
    });
    assert.deepStrictEqual(
      sensitive.files.map((f) => f.relPath).sort(),
      ['c.ts'],
      'case-sensitive should drop a.ts which only has TARGET in caps',
    );

    await api.changedFiles.clearTarget();
  });

  it('filterFiles applies include/exclude glob patterns to paths', async () => {
    const api = await getApi();
    const root = makeRepo();
    fs.mkdirSync(path.join(root, 'src'));
    fs.mkdirSync(path.join(root, 'test'));
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'a\n');
    fs.writeFileSync(path.join(root, 'src', 'a.test.ts'), 'test\n');
    fs.writeFileSync(path.join(root, 'test', 'b.test.ts'), 'test\n');
    fs.writeFileSync(path.join(root, 'README.md'), 'doc\n');
    commit(root, 'init');
    // Modify all so they show up as changed.
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'a2\n');
    fs.writeFileSync(path.join(root, 'src', 'a.test.ts'), 'test2\n');
    fs.writeFileSync(path.join(root, 'test', 'b.test.ts'), 'test2\n');
    fs.writeFileSync(path.join(root, 'README.md'), 'doc2\n');
    const headFull = git(root, ['rev-parse', 'HEAD']).trim();

    await api.changedFiles.setTarget(
      { ref: headFull, display: headFull.slice(0, 8) },
      fs.realpathSync.native(root),
    );
    await settle(50);
    const files = api.changedFiles.getAllFiles();

    const onlyTs = await filterFiles(files, {
      search: '',
      include: '**/*.ts',
      exclude: '**/*.test.ts',
      matchCase: false,
      matchWholeWord: false,
      useRegex: false,
    });
    assert.deepStrictEqual(
      onlyTs.files.map((f) => f.relPath).sort(),
      ['src/a.ts'],
    );

    await api.changedFiles.clearTarget();
  });

  it('does not leak stale files when target changes mid-refresh', async () => {
    const api = await getApi();
    const rootA = makeRepo();
    fs.writeFileSync(path.join(rootA, 'only-in-A.ts'), 'a\n');
    commit(rootA, 'init A');
    fs.writeFileSync(path.join(rootA, 'only-in-A.ts'), 'a2\n');
    const shaA = git(rootA, ['rev-parse', 'HEAD']).trim();

    const rootB = makeRepo();
    fs.writeFileSync(path.join(rootB, 'only-in-B.ts'), 'b\n');
    commit(rootB, 'init B');
    fs.writeFileSync(path.join(rootB, 'only-in-B.ts'), 'b2\n');
    const shaB = git(rootB, ['rev-parse', 'HEAD']).trim();

    // Kick off refresh A, then immediately replace with target B. Even if the
    // git call for A resolves later, the post-await guard must drop its result.
    const pA = api.changedFiles.setTarget(
      { ref: shaA, display: shaA.slice(0, 8) },
      fs.realpathSync.native(rootA),
    );
    const pB = api.changedFiles.setTarget(
      { ref: shaB, display: shaB.slice(0, 8) },
      fs.realpathSync.native(rootB),
    );
    await Promise.all([pA, pB]);
    await settle(80);

    const paths = api.changedFiles.getAllFiles().map((f) => f.relPath);
    assert.ok(
      paths.includes('only-in-B.ts'),
      `final state should reflect target B, got ${JSON.stringify(paths)}`,
    );
    assert.ok(
      !paths.includes('only-in-A.ts'),
      `stale target A file must not leak into target B, got ${JSON.stringify(paths)}`,
    );

    await api.changedFiles.clearTarget();
  });

  it('filterFiles regex mode handles a valid pattern and surfaces an error for an invalid one', async () => {
    const api = await getApi();
    const root = makeRepo();
    fs.writeFileSync(path.join(root, 'r.ts'), 'value: 1234\n');
    commit(root, 'init');
    fs.writeFileSync(path.join(root, 'r.ts'), 'value: 5678\n');
    const headFull = git(root, ['rev-parse', 'HEAD']).trim();

    await api.changedFiles.setTarget(
      { ref: headFull, display: headFull.slice(0, 8) },
      fs.realpathSync.native(root),
    );
    await settle(50);
    const files = api.changedFiles.getAllFiles();

    const valid = await filterFiles(files, {
      search: 'value:\\s*\\d+',
      include: '',
      exclude: '',
      matchCase: false,
      matchWholeWord: false,
      useRegex: true,
    });
    assert.strictEqual(valid.files.length, 1);
    assert.strictEqual(valid.error, undefined);

    const invalid = await filterFiles(files, {
      search: '[bad',
      include: '',
      exclude: '',
      matchCase: false,
      matchWholeWord: false,
      useRegex: true,
    });
    assert.ok(invalid.error, 'invalid regex should produce an error');
    // Path filters were no-ops; everything passes path filter.
    assert.strictEqual(invalid.files.length, files.length);

    await api.changedFiles.clearTarget();
  });

  it('revertFile restores a modified file to the target and drops it from the list', async () => {
    const api = await getApi();
    const root = makeRepo();
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 1;\n');
    commit(root, 'baseline');
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 99;\n');
    const headFull = git(root, ['rev-parse', 'HEAD']).trim();
    const repoRoot = realRepoPath(root);

    await api.changedFiles.setTarget({ ref: headFull, display: headFull.slice(0, 8) }, repoRoot);
    await settle(50);
    assert.ok(api.changedFiles.getAllFiles().some((f) => f.relPath === 'a.ts'));

    const prompts = await withWarningResponse('Revert', async () => {
      await vscode.commands.executeCommand('gitdiff.changedFiles.revertFile', {
        relPath: 'a.ts',
        absPath: path.join(repoRoot, 'a.ts'),
        status: 'M',
      });
    });
    await settle(50);

    assert.strictEqual(prompts.length, 1, 'a confirmation dialog must be shown');
    assert.match(prompts[0], /Revert/);
    assert.strictEqual(fs.readFileSync(path.join(repoRoot, 'a.ts'), 'utf8'), 'export const a = 1;\n');
    assert.ok(
      !api.changedFiles.getAllFiles().some((f) => f.relPath === 'a.ts'),
      'reverted file should no longer differ from the target',
    );

    await api.changedFiles.clearTarget();
  });

  it('revertFile does nothing when the confirmation is dismissed', async () => {
    const api = await getApi();
    const root = makeRepo();
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 1;\n');
    commit(root, 'baseline');
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 99;\n');
    const headFull = git(root, ['rev-parse', 'HEAD']).trim();
    const repoRoot = realRepoPath(root);

    await api.changedFiles.setTarget({ ref: headFull, display: headFull.slice(0, 8) }, repoRoot);
    await settle(50);

    const prompts = await withWarningResponse(undefined, async () => {
      await vscode.commands.executeCommand('gitdiff.changedFiles.revertFile', {
        relPath: 'a.ts',
        absPath: path.join(repoRoot, 'a.ts'),
        status: 'M',
      });
    });
    await settle(50);

    assert.strictEqual(prompts.length, 1, 'a confirmation dialog must be shown');
    assert.strictEqual(
      fs.readFileSync(path.join(repoRoot, 'a.ts'), 'utf8'),
      'export const a = 99;\n',
      'dismissing the dialog must leave the working-tree file untouched',
    );
    assert.ok(api.changedFiles.getAllFiles().some((f) => f.relPath === 'a.ts'));

    await api.changedFiles.clearTarget();
  });

  it('revertFile deletes a working-tree addition absent from the target', async () => {
    const api = await getApi();
    const root = makeRepo();
    fs.writeFileSync(path.join(root, 'kept.ts'), 'kept\n');
    commit(root, 'baseline');
    fs.writeFileSync(path.join(root, 'added.ts'), 'brand new\n');
    const headFull = git(root, ['rev-parse', 'HEAD']).trim();
    const repoRoot = realRepoPath(root);

    await api.changedFiles.setTarget({ ref: headFull, display: headFull.slice(0, 8) }, repoRoot);
    await settle(50);
    assert.ok(api.changedFiles.getAllFiles().some((f) => f.relPath === 'added.ts'));

    await withWarningResponse('Revert', async () => {
      await vscode.commands.executeCommand('gitdiff.changedFiles.revertFile', {
        relPath: 'added.ts',
        absPath: path.join(repoRoot, 'added.ts'),
        status: '?',
      });
    });
    await settle(50);

    assert.ok(!fs.existsSync(path.join(repoRoot, 'added.ts')), 'addition should be deleted');
    assert.ok(!api.changedFiles.getAllFiles().some((f) => f.relPath === 'added.ts'));

    await api.changedFiles.clearTarget();
  });

  it('revertFile recreates a file deleted from the working tree', async () => {
    const api = await getApi();
    const root = makeRepo();
    fs.writeFileSync(path.join(root, 'gone.ts'), 'restore me\n');
    commit(root, 'baseline');
    fs.unlinkSync(path.join(root, 'gone.ts'));
    git(root, ['rm', '--quiet', 'gone.ts']);
    const headFull = git(root, ['rev-parse', 'HEAD']).trim();
    const repoRoot = realRepoPath(root);

    await api.changedFiles.setTarget({ ref: headFull, display: headFull.slice(0, 8) }, repoRoot);
    await settle(50);
    assert.ok(api.changedFiles.getAllFiles().some((f) => f.relPath === 'gone.ts'));

    await withWarningResponse('Revert', async () => {
      await vscode.commands.executeCommand('gitdiff.changedFiles.revertFile', {
        relPath: 'gone.ts',
        absPath: path.join(repoRoot, 'gone.ts'),
        status: 'D',
      });
    });
    await settle(50);

    assert.strictEqual(fs.readFileSync(path.join(repoRoot, 'gone.ts'), 'utf8'), 'restore me\n');
    assert.ok(!api.changedFiles.getAllFiles().some((f) => f.relPath === 'gone.ts'));

    await api.changedFiles.clearTarget();
  });
});

describe('Typed target — free text in the target chooser (e2e)', function () {
  this.timeout(30000);

  /** Repo with two commits, a feature branch, and a tag; a.txt modified in WT. */
  function makeTypedRepo(): { root: string; firstSha: string; headSha: string } {
    const root = makeRepo();
    fs.writeFileSync(path.join(root, 'a.txt'), 'v1\n');
    commit(root, 'v1');
    const firstSha = git(root, ['rev-parse', 'HEAD']).trim();
    fs.writeFileSync(path.join(root, 'a.txt'), 'v2\n');
    commit(root, 'v2');
    const headSha = git(root, ['rev-parse', 'HEAD']).trim();
    git(root, ['branch', 'feature/typed']);
    git(root, ['tag', 'v9.9', firstSha]);
    fs.writeFileSync(path.join(root, 'a.txt'), 'WT\n');
    return { root, firstSha, headSha };
  }

  async function setTargetByTyping(root: string, typed: string): Promise<void> {
    await vscode.window.showTextDocument(vscode.Uri.file(path.join(root, 'a.txt')));
    await withTypedQuickPick(
      typed,
      (i) => i.typed === typed,
      () => vscode.commands.executeCommand('gitdiff.changedFiles.setTarget'),
    );
    await settle();
  }

  it('typing a branch name resolves it AND keeps branch (tip-tracking) semantics', async () => {
    const api = await getApi();
    const { root, headSha } = makeTypedRepo();
    await setTargetByTyping(root, 'feature/typed');

    const target = api.changedFiles.getCurrentTarget();
    assert.ok(target, 'expected a target to be set');
    assert.strictEqual(target!.display, 'feature/typed');
    assert.strictEqual(target!.branch, 'feature/typed');
    assert.strictEqual(target!.ref, headSha);
    // And the sidebar list is actually built against it.
    assert.ok(api.changedFiles.getAllFiles().some((f) => f.relPath === 'a.txt'));
    await api.changedFiles.clearTarget();
  });

  it('typing a short SHA pins the target to the full SHA (no branch semantics)', async () => {
    const api = await getApi();
    const { root, firstSha } = makeTypedRepo();
    await setTargetByTyping(root, firstSha.slice(0, 8));

    const target = api.changedFiles.getCurrentTarget();
    assert.ok(target);
    assert.strictEqual(target!.ref, firstSha);
    assert.strictEqual(target!.branch, undefined);
    assert.strictEqual(target!.display, firstSha.slice(0, 8));
    await api.changedFiles.clearTarget();
  });

  it('typing a tag resolves to its commit, displays the tag name, and stays pinned', async () => {
    const api = await getApi();
    const { root, firstSha } = makeTypedRepo();
    await setTargetByTyping(root, 'v9.9');

    const target = api.changedFiles.getCurrentTarget();
    assert.ok(target);
    assert.strictEqual(target!.ref, firstSha);
    assert.strictEqual(target!.display, 'v9.9');
    assert.strictEqual(target!.branch, undefined);
    await api.changedFiles.clearTarget();
  });

  it('typing a relative revision like HEAD~1 works and stays pinned', async () => {
    const api = await getApi();
    const { root, firstSha } = makeTypedRepo();
    await setTargetByTyping(root, 'HEAD~1');

    const target = api.changedFiles.getCurrentTarget();
    assert.ok(target);
    assert.strictEqual(target!.ref, firstSha);
    assert.strictEqual(target!.display, 'HEAD~1');
    assert.strictEqual(target!.branch, undefined);
    await api.changedFiles.clearTarget();
  });

  it('typing an unresolvable revision shows an error and leaves the target unchanged', async () => {
    const api = await getApi();
    const { root, headSha } = makeTypedRepo();
    // Seed a known-good target so we can prove the failed attempt didn't clobber it.
    await api.changedFiles.setTarget(
      { ref: headSha, display: 'sentinel' },
      realRepoPath(root),
    );
    await settle(50);

    const cap = captureMessages();
    try {
      await setTargetByTyping(root, 'no-such-revision-xyz');
    } finally {
      cap.restore();
    }
    assert.ok(
      cap.errors.some((e) => e.includes('no-such-revision-xyz')),
      `expected an invalid-revision error, got ${JSON.stringify(cap.errors)}`,
    );
    assert.strictEqual(api.changedFiles.getCurrentTarget()?.display, 'sentinel');
    await api.changedFiles.clearTarget();
  });
});

describe('Auto-refresh — gitdir watcher (e2e)', function () {
  this.timeout(30000);

  it('an external commit fires onDidChangeGitState', async () => {
    const api = await getApi();
    const root = makeRepo();
    fs.writeFileSync(path.join(root, 'w.txt'), 'v1\n');
    commit(root, 'v1');
    const full = git(root, ['rev-parse', 'HEAD']).trim();
    await api.changedFiles.setTarget({ ref: full, display: 'watch' }, realRepoPath(root));

    // The watcher installs asynchronously (a gitDir lookup runs first), and
    // filesystem events have platform-dependent latency — poke the repo in
    // rounds rather than sleeping one fixed guess.
    let fired = false;
    const sub = api.changedFiles.onDidChangeGitState(() => {
      fired = true;
    });
    try {
      for (let round = 0; round < 4 && !fired; round++) {
        git(root, ['commit', '--allow-empty', '-m', `tick-${round}`, '-q']);
        const deadline = Date.now() + 2500;
        while (!fired && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      assert.ok(fired, 'expected a git-state event after external commits');
    } finally {
      sub.dispose();
      await api.changedFiles.clearTarget();
    }
  });
});

describe('Changed Files — rows, refresh and revert (e2e)', function () {
  this.timeout(30000);

  function activeDiff(): vscode.TabInputTextDiff {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    assert.ok(input instanceof vscode.TabInputTextDiff, 'expected an active diff tab');
    return input;
  }

  afterEach(async () => {
    await (await getApi()).changedFiles.clearTarget();
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  it('opens a renamed row against its old content and a deleted row against nothing', async () => {
    const api = await getApi();
    const root = makeRepo();
    fs.writeFileSync(path.join(root, 'old.ts'), 'one\ntwo\nthree\nfour\n');
    fs.mkdirSync(path.join(root, 'dir'));
    fs.writeFileSync(path.join(root, 'dir', 'gone.ts'), 'goodbye\n');
    commit(root, 'baseline');
    git(root, ['mv', 'old.ts', 'new.ts']);
    fs.rmSync(path.join(root, 'dir'), { recursive: true });
    const ref = git(root, ['rev-parse', 'HEAD']).trim();
    await api.changedFiles.setTarget({ ref, display: 'HEAD' }, realRepoPath(root));
    const row = (p: string) => api.changedFiles.getAllFiles().find((f) => f.relPath === p);

    await vscode.commands.executeCommand('gitdiff.changedFiles.openFile', row('new.ts'));
    await settle();
    const renamed = await vscode.workspace.openTextDocument(activeDiff().original);
    assert.strictEqual(renamed.getText(), 'one\ntwo\nthree\nfour\n');

    await vscode.commands.executeCommand('gitdiff.changedFiles.openFile', row('dir/gone.ts'));
    await settle();
    const deleted = activeDiff();
    assert.strictEqual(
      (await vscode.workspace.openTextDocument(deleted.original)).getText(),
      'goodbye\n',
    );
    assert.strictEqual((await vscode.workspace.openTextDocument(deleted.modified)).getText(), '');
  });

  it('moves the sidebar along when a refreshed diff follows its branch', async () => {
    const api = await getApi();
    const root = makeRepo();
    const file = path.join(root, 'a.ts');
    fs.writeFileSync(file, 'v1\n');
    commit(root, 'v1');
    fs.writeFileSync(file, 'WT\n');
    const ref = git(root, ['rev-parse', 'HEAD']).trim();
    await api.changedFiles.setTarget({ ref, display: 'main', branch: 'main' }, realRepoPath(root));
    await vscode.commands.executeCommand(
      'gitdiff.changedFiles.openFile',
      api.changedFiles.getAllFiles()[0],
    );
    await settle();

    fs.writeFileSync(file, 'v2\n');
    commit(root, 'v2');
    fs.writeFileSync(file, 'WT2\n');
    await vscode.commands.executeCommand('gitdiff.refresh');
    await settle();

    const tip = git(root, ['rev-parse', 'HEAD']).trim();
    assert.strictEqual(new URLSearchParams(activeDiff().original.query).get('ref'), tip);
    assert.strictEqual(api.changedFiles.getCurrentTarget()?.ref, tip);
  });

  it('refresh gives a recreated file its editable side back', async () => {
    const api = await getApi();
    const root = makeRepo();
    const file = path.join(realRepoPath(root), 'a.ts');
    fs.writeFileSync(file, 'v1\n');
    commit(root, 'v1');
    fs.unlinkSync(file);
    const ref = git(root, ['rev-parse', 'HEAD']).trim();
    await api.changedFiles.setTarget({ ref, display: ref.slice(0, 8) }, realRepoPath(root));
    await vscode.commands.executeCommand(
      'gitdiff.changedFiles.openFile',
      api.changedFiles.getAllFiles()[0],
    );
    await settle();
    assert.strictEqual(activeDiff().modified.scheme, 'gitdiff');

    fs.writeFileSync(file, 'back\n');
    await vscode.commands.executeCommand('gitdiff.refresh');
    await settle();
    assert.strictEqual(activeDiff().modified.toString(), vscode.Uri.file(file).toString());
    assert.strictEqual(new URLSearchParams(activeDiff().original.query).get('ref'), ref);
  });

  it('stops a runaway search at once when it is cancelled', async () => {
    const root = makeRepo();
    const absPath = path.join(root, 'a.txt');
    fs.writeFileSync(absPath, `${'a'.repeat(40)}!\n`);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 300);
    const started = Date.now();
    const { error } = await filterFiles(
      [{ relPath: 'a.txt', absPath, status: 'M' }],
      {
        search: '^(a+)+$',
        include: '',
        exclude: '',
        matchCase: false,
        matchWholeWord: false,
        useRegex: true,
      },
      { signal: abort.signal },
    );
    assert.strictEqual(error, undefined, 'a cancelled search is not a failed one');
    assert.ok(Date.now() - started < 1500, 'should not wait for the time limit');
  });

  it('revertFile ignores a row that is not in the current list', async () => {
    const api = await getApi();
    const roots = [makeRepo(), makeRepo()];
    for (const root of roots) {
      fs.writeFileSync(path.join(root, 'a.ts'), 'v1\n');
      commit(root, 'v1');
      fs.writeFileSync(path.join(root, 'a.ts'), 'local work\n');
    }
    const ref = git(roots[1], ['rev-parse', 'HEAD']).trim();
    await api.changedFiles.setTarget({ ref, display: 'HEAD' }, realRepoPath(roots[1]));

    for (const row of [
      { relPath: 'a.ts', absPath: path.join(realRepoPath(roots[0]), 'a.ts'), status: 'M' },
      { relPath: 'x/../a.ts', absPath: path.join(realRepoPath(roots[1]), 'a.ts'), status: 'A' },
    ]) {
      const prompts = await withWarningResponse('Revert', async () => {
        await vscode.commands.executeCommand('gitdiff.changedFiles.revertFile', row);
      });
      assert.match(prompts.join(), /not in the Changed Files list/);
    }
    for (const root of roots) {
      assert.strictEqual(fs.readFileSync(path.join(root, 'a.ts'), 'utf8'), 'local work\n');
    }
  });

  it('revertFile leaves a file alone that appeared while the prompt was open', async () => {
    const api = await getApi();
    const root = makeRepo();
    const file = path.join(root, 'a.ts');
    fs.writeFileSync(file, 'v1\n');
    commit(root, 'v1');
    fs.unlinkSync(file);
    const ref = git(root, ['rev-parse', 'HEAD']).trim();
    await api.changedFiles.setTarget({ ref, display: 'HEAD' }, realRepoPath(root));
    const row = api.changedFiles.getAllFiles()[0];

    const warn = vscode.window.showWarningMessage;
    const error = vscode.window.showErrorMessage;
    const errors: string[] = [];
    const patched = vscode.window as unknown as Record<string, unknown>;
    patched.showWarningMessage = async (message: string) => {
      assert.match(message, /brings the deleted file back\./);
      fs.writeFileSync(file, 'new work\n');
      return 'Revert';
    };
    patched.showErrorMessage = async (message: string) => void errors.push(message);
    try {
      await vscode.commands.executeCommand('gitdiff.changedFiles.revertFile', row);
    } finally {
      patched.showWarningMessage = warn;
      patched.showErrorMessage = error;
    }
    assert.match(errors.join(), /changed after you were asked/);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'new work\n');
  });

  it('revertFile says that a staged draft of a deleted file goes too', async () => {
    const api = await getApi();
    const root = makeRepo();
    const file = path.join(root, 'a.ts');
    fs.writeFileSync(file, 'v1\n');
    commit(root, 'v1');
    fs.writeFileSync(file, 'draft\n');
    git(root, ['add', 'a.ts']);
    fs.unlinkSync(file);
    const ref = git(root, ['rev-parse', 'HEAD']).trim();
    await api.changedFiles.setTarget({ ref, display: 'HEAD' }, realRepoPath(root));
    const prompts = await withWarningResponse(undefined, async () => {
      await vscode.commands.executeCommand(
        'gitdiff.changedFiles.revertFile',
        api.changedFiles.getAllFiles()[0],
      );
    });
    assert.match(prompts.join(), /discards the changes to it that you staged/);
    assert.strictEqual(git(root, ['show', ':a.ts']), 'draft\n');
  });

  it('refresh follows the branch, not a new tag of the same name', async () => {
    const api = await getApi();
    const root = makeRepo();
    const file = path.join(root, 'a.ts');
    fs.writeFileSync(file, 'v1\n');
    commit(root, 'v1');
    git(root, ['branch', 'topic']);
    const ref = git(root, ['rev-parse', 'HEAD']).trim();
    fs.writeFileSync(file, 'v2\n');
    commit(root, 'v2');
    fs.writeFileSync(file, 'WT\n');
    await api.changedFiles.setTarget({ ref, display: 'topic', branch: 'topic' }, realRepoPath(root));
    await vscode.commands.executeCommand(
      'gitdiff.changedFiles.openFile',
      api.changedFiles.getAllFiles()[0],
    );
    await settle();
    git(root, ['tag', 'topic']);
    await vscode.commands.executeCommand('gitdiff.refresh');
    await settle();
    assert.strictEqual(new URLSearchParams(activeDiff().original.query).get('ref'), ref);
    assert.strictEqual(api.changedFiles.getCurrentTarget()?.ref, ref);
  });

  it('refresh shows the old content once git sees a new file as renamed', async () => {
    const api = await getApi();
    const root = makeRepo();
    fs.writeFileSync(path.join(root, 'old.ts'), 'one\ntwo\nthree\n');
    commit(root, 'v1');
    fs.copyFileSync(path.join(root, 'old.ts'), path.join(root, 'new.ts'));
    const ref = git(root, ['rev-parse', 'HEAD']).trim();
    await api.changedFiles.setTarget({ ref, display: 'HEAD' }, realRepoPath(root));
    await vscode.commands.executeCommand(
      'gitdiff.changedFiles.openFile',
      api.changedFiles.getAllFiles()[0],
    );
    await settle();
    const left = async (): Promise<string> =>
      (await vscode.workspace.openTextDocument(activeDiff().original)).getText();
    assert.strictEqual(await left(), '');

    git(root, ['rm', '-q', 'old.ts']);
    git(root, ['add', 'new.ts']);
    await vscode.commands.executeCommand('gitdiff.refresh');
    await settle();
    assert.strictEqual(await left(), 'one\ntwo\nthree\n');

    // And nothing again once it is no longer a rename.
    git(root, ['reset', '-q']);
    git(root, ['checkout', '-q', '--', 'old.ts']);
    await vscode.commands.executeCommand('gitdiff.refresh');
    await settle();
    assert.strictEqual(await left(), '');
  });

  it('gives up on a runaway search pattern with an error', async () => {
    const root = makeRepo();
    const absPath = path.join(root, 'a.txt');
    fs.writeFileSync(absPath, `${'a'.repeat(40)}!\n`);
    const { files, error } = await filterFiles([{ relPath: 'a.txt', absPath, status: 'M' }], {
      search: '^(a+)+$',
      include: '',
      exclude: '',
      matchCase: false,
      matchWholeWord: false,
      useRegex: true,
    });
    assert.match(error ?? '', /too long/);
    assert.strictEqual(files.length, 1, 'path filters still apply');
  });
});
