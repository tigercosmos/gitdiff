import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// `changedFilesProvider.ts` imports `vscode` at module load time. Stub it
// before requiring the module — same pattern as the other unit tests.
const Module = require('module');
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request: string, ...rest: unknown[]) {
  if (request === 'vscode') {
    return require.resolve('./_vscode-stub-full');
  }
  return originalResolve.call(this, request, ...rest);
};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const stub = require('./_vscode-stub-full');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ChangedFilesProvider } = require('../../src/changedFilesProvider');

type Msg = Record<string, unknown>;

/** Enough of GitService for a target to be set and a list to be produced. */
const fakeGit = {
  gitDir: async (repoRoot: string) => `${repoRoot}/.git`,
  listChangedPaths: async () => [{ relPath: 'src/a.ts', status: 'M' as const }],
  listUntrackedPaths: async () => [],
  listWorktrees: async () => [],
  listSkipWorktreePaths: async () => [],
  diffNumstat: async () => [{ relPath: 'src/a.ts', counts: { added: 3, deleted: 1 } }],
};

interface Harness {
  provider: any;
  posted: Msg[];
  store: Map<string, unknown>;
  /** Deliver a message from the webview to the provider. */
  send: (m: Msg) => void;
}

function setup(git: object = fakeGit, seed: Record<string, unknown> = {}): Harness {
  const posted: Msg[] = [];
  const store = new Map<string, unknown>(Object.entries(seed));
  const memento = {
    get: (key: string) => store.get(key),
    update: async (key: string, value: unknown) => {
      store.set(key, value);
    },
  };
  let send: (m: Msg) => void = () => {};
  const provider = new ChangedFilesProvider(git, memento, stub.Uri.file('/ext'));
  provider.resolveWebviewView({
    webview: {
      options: {},
      html: '',
      cspSource: 'vscode-webview://test',
      onDidReceiveMessage: (cb: (m: Msg) => void) => {
        send = cb;
        return { dispose() {} };
      },
      postMessage: (m: Msg) => {
        posted.push(m);
        return Promise.resolve(true);
      },
    },
    visible: true,
    onDidDispose: () => ({ dispose() {} }),
    onDidChangeVisibility: () => ({ dispose() {} }),
  });
  return { provider, posted, store, send: (m) => send(m) };
}

function lastFilesMessage(posted: Msg[]): Msg {
  const files = posted.filter((m) => m.type === 'files');
  assert.ok(files.length > 0, 'expected a files message');
  return files[files.length - 1];
}

const TARGET = { ref: 'a'.repeat(40), display: 'upstream/master', branch: 'upstream/master' };

describe('ChangedFilesProvider failed quiet refresh', () => {
  // A first load shows "Loading…". If an automatic refresh supersedes it and
  // then fails, it must still clear that state: the first load's result is
  // discarded, so nothing else would.
  it('clears "Loading…" when there is no earlier list to keep', async () => {
    let release!: () => void;
    let calls = 0;
    const git = {
      ...fakeGit,
      listChangedPaths: async () => {
        calls++;
        if (calls === 1) {
          await new Promise<void>((r) => (release = r));
          return [{ relPath: 'src/a.ts', status: 'M' as const }];
        }
        throw new Error('index.lock exists');
      },
    };
    const { provider, posted } = setup(git);
    const first = provider.setTarget(TARGET, '/repo');
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(lastFilesMessage(posted).loading, true);
    await provider.refresh({ quiet: true });
    release();
    await first;
    const msg = lastFilesMessage(posted);
    assert.ok(!msg.loading, 'expected the loading state to be cleared');
    assert.deepStrictEqual(msg.files, []);
    provider.dispose();
  });

  it('keeps the last good list when there is one', async () => {
    let fail = false;
    const git = {
      ...fakeGit,
      listChangedPaths: async () => {
        if (fail) throw new Error('index.lock exists');
        return [{ relPath: 'src/a.ts', status: 'M' as const }];
      },
    };
    const { provider, posted } = setup(git);
    await provider.setTarget(TARGET, '/repo');
    const before = posted.length;
    fail = true;
    await provider.refresh({ quiet: true });
    assert.strictEqual(posted.slice(before).filter((m) => m.type === 'files').length, 0);
    assert.strictEqual(provider.getAllFiles().length, 1);
    provider.dispose();
  });
});

describe('ChangedFilesProvider target messages', () => {
  it('names the target repo so a cross-repo pin is visible in the view', async () => {
    const { provider, posted } = setup();
    await provider.setTarget(TARGET, '/repo/.claude/worktrees/agent-mvp-step3');
    const msg = lastFilesMessage(posted);
    assert.strictEqual(msg.repoLabel, 'agent-mvp-step3');
    assert.strictEqual(msg.repoPath, '/repo/.claude/worktrees/agent-mvp-step3');
    assert.strictEqual(msg.targetLabel, 'upstream/master');
    provider.dispose();
  });

  // path.basename('/') is '' — the label must never come through blank.
  it('falls back to the root itself when the repo root has no basename', async () => {
    const { provider, posted } = setup();
    await provider.setTarget(TARGET, '/');
    assert.strictEqual(lastFilesMessage(posted).repoLabel, '/');
    provider.dispose();
  });

  it('drops the repo once the target is cleared', async () => {
    const { provider, posted } = setup();
    await provider.setTarget(TARGET, '/repo');
    await provider.clearTarget();
    const msg = lastFilesMessage(posted);
    assert.strictEqual(msg.hasTarget, false);
    assert.strictEqual(msg.repoLabel, undefined);
    provider.dispose();
  });

  it('re-labels when the target moves to another repo', async () => {
    const { provider, posted } = setup();
    await provider.setTarget(TARGET, '/repo');
    await provider.setTarget(TARGET, '/repo/.claude/worktrees/wt');
    const msg = lastFilesMessage(posted);
    assert.strictEqual(msg.repoLabel, 'wt');
    assert.strictEqual(msg.repoPath, '/repo/.claude/worktrees/wt');
    provider.dispose();
  });
});

describe('ChangedFilesProvider view mode', () => {
  it('defaults to the tree layout', () => {
    const { provider } = setup();
    assert.strictEqual(provider.getViewMode(), 'tree');
    provider.dispose();
  });

  it('restores a persisted layout and ignores garbage in workspaceState', () => {
    const list = setup(fakeGit, { 'gitdiff.changedFiles.viewMode': 'list' });
    assert.strictEqual(list.provider.getViewMode(), 'list');
    list.provider.dispose();
    const junk = setup(fakeGit, { 'gitdiff.changedFiles.viewMode': { nope: 1 } });
    assert.strictEqual(junk.provider.getViewMode(), 'tree');
    junk.provider.dispose();
  });

  it('persists a toggle, tells the webview, and fires the change event', async () => {
    const { provider, posted, store } = setup();
    const fired: string[] = [];
    provider.onDidChangeViewMode((m: string) => fired.push(m));
    await provider.setViewMode('list');
    assert.strictEqual(provider.getViewMode(), 'list');
    assert.strictEqual(store.get('gitdiff.changedFiles.viewMode'), 'list');
    assert.deepStrictEqual(fired, ['list']);
    assert.deepStrictEqual(posted.filter((m) => m.type === 'viewMode'), [
      { type: 'viewMode', viewMode: 'list' },
    ]);
    // Setting the same mode again is a no-op: no message, no event.
    await provider.setViewMode('list');
    assert.deepStrictEqual(fired, ['list']);
    assert.strictEqual(posted.filter((m) => m.type === 'viewMode').length, 1);
    provider.dispose();
  });
});

describe('ChangedFilesProvider line counts', () => {
  const LINE_COUNTS_KEY = 'gitdiff.changedFiles.showLineCounts';

  it('are shown by default and a persisted choice is restored', () => {
    const def = setup();
    assert.strictEqual(def.provider.getShowLineCounts(), true);
    def.provider.dispose();
    const off = setup(fakeGit, { [LINE_COUNTS_KEY]: false });
    assert.strictEqual(off.provider.getShowLineCounts(), false);
    off.provider.dispose();
    const junk = setup(fakeGit, { [LINE_COUNTS_KEY]: 'nope' });
    assert.strictEqual(junk.provider.getShowLineCounts(), true);
    junk.provider.dispose();
  });

  it('attaches numstat counts to each file row', async () => {
    const { provider, posted } = setup();
    await provider.setTarget(TARGET, '/repo');
    assert.deepStrictEqual(lastFilesMessage(posted).files, [
      { relPath: 'src/a.ts', status: 'M', counts: { added: 3, deleted: 1 } },
    ]);
    provider.dispose();
  });

  it('passes a binary file through as binary', async () => {
    const git = {
      ...fakeGit,
      diffNumstat: async () => [{ relPath: 'src/a.ts', counts: 'binary' }],
    };
    const { provider, posted } = setup(git);
    await provider.setTarget(TARGET, '/repo');
    assert.deepStrictEqual(lastFilesMessage(posted).files, [
      { relPath: 'src/a.ts', status: 'M', counts: 'binary' },
    ]);
    provider.dispose();
  });

  it('still lists the files when numstat fails', async () => {
    const git = {
      ...fakeGit,
      diffNumstat: async () => {
        throw new Error('boom');
      },
    };
    const { provider, posted } = setup(git);
    await provider.setTarget(TARGET, '/repo');
    assert.deepStrictEqual(lastFilesMessage(posted).files, [{ relPath: 'src/a.ts', status: 'M' }]);
    provider.dispose();
  });

  it('skips numstat while hidden, and re-lists with counts when shown', async () => {
    let numstatCalls = 0;
    const git = {
      ...fakeGit,
      diffNumstat: async () => {
        numstatCalls++;
        return fakeGit.diffNumstat();
      },
    };
    const { provider, posted, store } = setup(git, { [LINE_COUNTS_KEY]: false });
    const fired: boolean[] = [];
    provider.onDidChangeShowLineCounts((v: boolean) => fired.push(v));
    await provider.setTarget(TARGET, '/repo');
    assert.strictEqual(numstatCalls, 0);
    assert.deepStrictEqual(lastFilesMessage(posted).files, [{ relPath: 'src/a.ts', status: 'M' }]);

    await provider.setShowLineCounts(true);
    assert.strictEqual(store.get(LINE_COUNTS_KEY), true);
    assert.deepStrictEqual(fired, [true]);
    assert.deepStrictEqual(posted.filter((m) => m.type === 'lineCounts'), [
      { type: 'lineCounts', show: true },
    ]);
    assert.strictEqual(numstatCalls, 1);
    assert.deepStrictEqual(lastFilesMessage(posted).files, [
      { relPath: 'src/a.ts', status: 'M', counts: { added: 3, deleted: 1 } },
    ]);

    // Hiding is webview-only: no re-list. Showing again reuses the counts
    // the list still holds.
    await provider.setShowLineCounts(false);
    await provider.setShowLineCounts(true);
    assert.strictEqual(numstatCalls, 1);
    assert.deepStrictEqual(fired, [true, false, true]);
    provider.dispose();
  });

  // Hide, start a refresh, show before it lands: the count-less refresh must
  // not be the list that ends up on screen.
  it('re-lists with counts when shown while a count-less refresh is running', async () => {
    // While `gated`, each listChangedPaths call waits for its own release.
    let gated = false;
    const gates: Array<() => void> = [];
    const git = {
      ...fakeGit,
      listChangedPaths: async () => {
        if (gated) await new Promise<void>((r) => gates.push(r));
        return fakeGit.listChangedPaths();
      },
    };
    const { provider, posted } = setup(git);
    await provider.setTarget(TARGET, '/repo');
    await provider.setShowLineCounts(false);
    gated = true;
    const countless = provider.refresh();
    await new Promise((r) => setImmediate(r));
    const shown = provider.setShowLineCounts(true);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(gates.length, 2, 'showing the counts must start a new list build');
    // Let the newer build land first, then the stale count-less one.
    gates[1]();
    await shown;
    gates[0]();
    await countless;
    assert.deepStrictEqual(lastFilesMessage(posted).files, [
      { relPath: 'src/a.ts', status: 'M', counts: { added: 3, deleted: 1 } },
    ]);
    provider.dispose();
  });

  it('counts the lines of untracked files as added lines', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitdiff-loc-'));
    try {
      fs.writeFileSync(path.join(root, 'new.txt'), 'one\ntwo\nthree');
      const git = { ...fakeGit, listUntrackedPaths: async () => ['new.txt'] };
      const { provider, posted } = setup(git);
      await provider.setTarget(TARGET, root);
      assert.deepStrictEqual(lastFilesMessage(posted).files, [
        { relPath: 'new.txt', status: '?', counts: { added: 3, deleted: 0 } },
        { relPath: 'src/a.ts', status: 'M', counts: { added: 3, deleted: 1 } },
      ]);
      provider.dispose();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('sends the setting to the webview on init', async () => {
    const { provider, posted, send } = setup(fakeGit, { [LINE_COUNTS_KEY]: false });
    send({ type: 'ready' });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(posted.find((m) => m.type === 'init')?.showLineCounts, false);
    provider.dispose();
  });
});

describe('ChangedFilesProvider files removed from the index but still on disk', () => {
  it('lists them as modified, not as deleted or new', async () => {
    const git = {
      ...fakeGit,
      listChangedPaths: async () => [
        { relPath: 'recreated.ts', status: 'D' as const },
        { relPath: 'new.ts', status: 'R' as const, origPath: 'old.ts' },
        { relPath: 'gone.ts', status: 'D' as const },
      ],
      listUntrackedPaths: async () => ['recreated.ts', 'old.ts', 'extra.ts'],
      diffNumstat: async () => [
        { relPath: 'recreated.ts', counts: { added: 0, deleted: 9 } },
        { relPath: 'gone.ts', counts: { added: 0, deleted: 4 } },
      ],
    };
    const { provider } = setup(git);
    await provider.setTarget(TARGET, '/repo');
    assert.deepStrictEqual(
      provider.getAllFiles().map((f: any) => [f.relPath, f.status, f.counts]),
      [
        ['extra.ts', '?', undefined],
        ['gone.ts', 'D', { added: 0, deleted: 4 }],
        ['new.ts', 'R', undefined],
        ['old.ts', 'M', undefined],
        ['recreated.ts', 'M', undefined],
      ],
    );
    provider.dispose();
  });
});

describe('ChangedFilesProvider ignored copy of a removed file', () => {
  it('is listed as modified, but a case-only rename is left alone', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitdiff-ignored-'));
    try {
      for (const f of ['local.env', 'Foo.ts']) fs.writeFileSync(path.join(root, f), 'x\n');
      const git = {
        ...fakeGit,
        listChangedPaths: async () => [
          { relPath: 'local.env', status: 'D' as const },
          { relPath: 'gone.ts', status: 'D' as const },
          { relPath: 'Foo.ts', status: 'D' as const },
          { relPath: 'foo.ts', status: 'A' as const },
        ],
        listUntrackedPaths: async () => [],
        diffNumstat: async () => [],
      };
      const { provider } = setup(git);
      await provider.setTarget(TARGET, root);
      const status = Object.fromEntries(
        provider.getAllFiles().map((f: any) => [f.relPath, f.status]),
      );
      assert.deepStrictEqual(status, { 'local.env': 'M', 'gone.ts': 'D', 'Foo.ts': 'D', 'foo.ts': 'A' });
      provider.dispose();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ChangedFilesProvider files that are not really in the tree', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitdiff-absent-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('leaves out what sparse checkout left out, but no other missing file', async () => {
    fs.writeFileSync(path.join(root, 'here.ts'), 'x\n');
    const { provider } = setup({
      ...fakeGit,
      listChangedPaths: async () =>
        ['here.ts', 'outside.ts', 'racing.ts'].map((relPath) => ({ relPath, status: 'M' })),
      listSkipWorktreePaths: async () => ['outside.ts', 'here.ts'],
    });
    await provider.setTarget(TARGET, root);
    assert.deepStrictEqual(
      provider.getAllFiles().map((f: any) => f.relPath),
      ['here.ts', 'racing.ts'],
    );
    provider.dispose();
  });

  it('lists a file that moved out of the sparse checkout as deleted', async () => {
    const { provider } = setup({
      ...fakeGit,
      listChangedPaths: async () => [{ relPath: 'out/new', status: 'R', origPath: 'in/old' }],
      listSkipWorktreePaths: async () => ['out/new'],
    });
    await provider.setTarget(TARGET, root);
    assert.deepStrictEqual(
      provider.getAllFiles().map((f: any) => [f.relPath, f.status]),
      [['in/old', 'D']],
    );
    provider.dispose();
  });

  it('keeps a deleted file deleted when its folder became a link to another', async function () {
    fs.mkdirSync(path.join(root, 'other'));
    fs.writeFileSync(path.join(root, 'other', 'f'), 'x\n');
    try {
      fs.symlinkSync(path.join(root, 'other'), path.join(root, 'orig'));
    } catch {
      this.skip();
    }
    const { provider } = setup({
      ...fakeGit,
      listChangedPaths: async () => [{ relPath: 'orig/f', status: 'D' }],
    });
    await provider.setTarget(TARGET, root);
    assert.strictEqual(provider.getAllFiles()[0].status, 'D');
    provider.dispose();
  });
});

describe('ChangedFilesProvider row clicks', () => {
  it('ignores a click on a row of a list from another repo', async () => {
    const original = stub.commands.executeCommand;
    const ran: string[] = [];
    stub.commands.executeCommand = async (command: string, arg?: { absPath?: string }) => {
      if (/File$/.test(command)) ran.push(`${command} ${arg?.absPath}`);
    };
    try {
      const { provider, posted, send } = setup();
      await provider.setTarget(TARGET, '/repo');
      const relPath = 'src/a.ts';
      assert.strictEqual(lastFilesMessage(posted).repoPath, '/repo');
      send({ type: 'revertFile', relPath, repoPath: '/other' });
      send({ type: 'openFile', relPath, repoPath: '/other' });
      assert.deepStrictEqual(ran, []);
      send({ type: 'revertFile', relPath, repoPath: '/repo' });
      assert.strictEqual(ran.length, 1);
      provider.dispose();
    } finally {
      stub.commands.executeCommand = original;
    }
  });
});

describe('ChangedFilesProvider disposal', () => {
  it('starts nothing when disposed while the target is being saved', async () => {
    let calls = 0;
    const git = {
      ...fakeGit,
      gitDir: async () => {
        calls++;
        return '/repo/.git';
      },
      listChangedPaths: async () => {
        calls++;
        return [];
      },
    };
    const { provider } = setup(git);
    const pending = provider.setTarget(TARGET, '/repo');
    provider.dispose();
    await pending;
    assert.strictEqual(calls, 0);
  });

  it('does not install watchers once disposed', async () => {
    let release!: (dir: string) => void;
    const git = { ...fakeGit, gitDir: () => new Promise<string>((r) => (release = r)) };
    const { provider } = setup(git);
    await provider.setTarget(TARGET, '/repo');
    const original = stub.workspace.createFileSystemWatcher;
    let created = 0;
    stub.workspace.createFileSystemWatcher = (...a: unknown[]) => {
      created++;
      return original(...a);
    };
    try {
      provider.dispose();
      release('/repo/.git');
      await new Promise((r) => setImmediate(r));
      assert.strictEqual(created, 0);
    } finally {
      stub.workspace.createFileSystemWatcher = original;
    }
  });
});
