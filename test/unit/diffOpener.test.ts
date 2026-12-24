import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// `diffOpener.ts` imports `vscode` at module load time. Stub it before
// requiring the module — same pattern as the other unit tests.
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
const { DiffOpener } = require('../../src/diffOpener');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { GitService } = require('../../src/gitService');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { decodeGitdiffUri } = require('../../src/util/uri');

describe('DiffOpener in a symlinked workspace', () => {
  const originalExecute = stub.commands.executeCommand;
  let base: string;
  let root: string;
  let alias: string;
  let sha: string;

  before(function () {
    // The stub's workspace lookup handles POSIX paths only, and creating
    // symlinks on Windows needs a privilege.
    if (process.platform === 'win32') this.skip();
    base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gitdiff-opener-')));
    root = path.join(base, 'repo');
    alias = path.join(base, 'workspace');
    fs.mkdirSync(path.join(root, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'pkg', 'a.txt'), 'one\n');
    fs.symlinkSync('pkg', path.join(root, 'link'));
    fs.symlinkSync(root, alias);
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
        .toString()
        .trim();
    git('init', '-q');
    git('add', '.');
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');
    sha = git('rev-parse', 'HEAD');
  });

  afterEach(() => {
    stub.workspace.workspaceFolders = undefined;
    stub.commands.executeCommand = originalExecute;
  });

  after(() => {
    if (base) fs.rmSync(base, { recursive: true, force: true });
  });

  async function open(folders: string[], file: string, relPathAtTarget?: string) {
    stub.workspace.workspaceFolders = folders.map((p, index) => ({
      uri: stub.Uri.file(p),
      name: p,
      index,
    }));
    let sides: { left: any; right: any } | undefined;
    stub.commands.executeCommand = async (_command: string, left: any, right: any) => {
      sides = { left, right };
    };
    await new DiffOpener(new GitService()).open(
      stub.Uri.file(file),
      { ref: sha, display: 'HEAD' },
      relPathAtTarget,
    );
    assert.ok(sides, 'expected a diff to open');
    const parts = decodeGitdiffUri(sides.left);
    assert.strictEqual(parts.repoRoot, root);
    return { left: sides.left.path, right: sides.right.path, relPath: parts.relPath };
  }

  it('maps a physical path from the sidebar to the workspace path', async () => {
    const shown = path.join(alias, 'pkg/a.txt');
    assert.deepStrictEqual(await open([alias], path.join(root, 'pkg/a.txt')), {
      left: shown,
      right: shown,
      relPath: 'pkg/a.txt',
    });
  });

  it('keeps a workspace path that goes through a directory symlink in the repo', async () => {
    const shown = path.join(alias, 'link/a.txt');
    assert.deepStrictEqual(await open([alias], shown), {
      left: shown,
      right: shown,
      relPath: 'pkg/a.txt',
    });
  });

  it('keeps a path under another open folder when the alias is open too', async () => {
    const shown = path.join(root, 'pkg/a.txt');
    assert.deepStrictEqual(await open([alias, path.join(root, 'pkg')], shown), {
      left: '/pkg/a.txt',
      right: shown,
      relPath: 'pkg/a.txt',
    });
  });

  it('maps to a workspace folder that is a symlink to a subfolder of the repo', async () => {
    const sub = path.join(base, 'sub');
    fs.symlinkSync(path.join(root, 'pkg'), sub);
    const shown = path.join(sub, 'a.txt');
    assert.deepStrictEqual(await open([sub], path.join(root, 'pkg/a.txt')), {
      left: shown,
      right: shown,
      relPath: 'pkg/a.txt',
    });
  });

  it('maps through a symlink to the repo directly inside a workspace folder', async () => {
    const parent = path.join(base, 'parent');
    fs.mkdirSync(parent);
    fs.symlinkSync(root, path.join(parent, 'linked'));
    const shown = path.join(parent, 'linked/pkg/a.txt');
    assert.deepStrictEqual(await open([parent], path.join(root, 'pkg/a.txt')), {
      left: shown,
      right: shown,
      relPath: 'pkg/a.txt',
    });
  });

  it('notices at once that a link now leads to another repo', async () => {
    const parent = path.join(base, 'parent2');
    const link = path.join(parent, 'current');
    const file = path.join(root, 'pkg/a.txt');
    fs.mkdirSync(parent);
    fs.symlinkSync(root, link);
    assert.strictEqual((await open([parent], file)).right, path.join(link, 'pkg/a.txt'));
    fs.unlinkSync(link);
    fs.mkdirSync(path.join(base, 'elsewhere'));
    fs.symlinkSync(path.join(base, 'elsewhere'), link);
    assert.strictEqual((await open([parent], file)).right, file);
  });

  it('maps through a link in a workspace folder to a subfolder of the repo', async () => {
    const ws = path.join(base, 'ws');
    fs.mkdirSync(ws);
    fs.symlinkSync(path.join(root, 'pkg'), path.join(ws, 'pkg-link'));
    const got = await open([ws], path.join(root, 'pkg/a.txt'));
    assert.strictEqual(got.right, path.join(ws, 'pkg-link/a.txt'));
  });

  it('keeps both names of a rename under the folder that shows the file', async () => {
    fs.writeFileSync(path.join(root, 'pkg/b.txt'), 'one\n');
    const folders = [alias, path.join(root, 'pkg')];
    const got = await open(folders, path.join(root, 'pkg/b.txt'), 'pkg/a.txt');
    assert.strictEqual(got.right, path.join(root, 'pkg/b.txt'));
    assert.ok(!got.left.startsWith(alias), `left side left the folder: ${got.left}`);
  });

  it('shows the old name on the left for a renamed file', async () => {
    assert.deepStrictEqual(await open([alias], path.join(root, 'pkg/b.txt'), 'pkg/a.txt'), {
      left: path.join(alias, 'pkg/a.txt'),
      right: path.join(alias, 'pkg/b.txt'),
      relPath: 'pkg/a.txt',
    });
  });
});

describe('DiffOpener', () => {
  const originalExecute = stub.commands.executeCommand;
  const originalWarn = stub.window.showWarningMessage;
  const originalError = stub.window.showErrorMessage;
  let root: string;
  let sha: string;
  let opened: { left: any; right: any; title: string } | undefined;
  let messages: string[];

  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args]).toString().trim();

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gitdiff-opener-')));
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'diff.renames', 'true');
    fs.mkdirSync(path.join(root, 'dir'));
    fs.writeFileSync(path.join(root, 'dir', 'only.txt'), 'x\n');
    fs.writeFileSync(path.join(root, 'old.txt'), 'line1\nline2\nline3\n');
    git('add', '.');
    git('commit', '-qm', 'init');
    sha = git('rev-parse', 'HEAD');
    opened = undefined;
    messages = [];
    stub.commands.executeCommand = async (_c: string, left: any, right: any, title: string) => {
      opened = { left, right, title };
    };
    stub.window.showWarningMessage = async (m: string) => void messages.push(m);
    stub.window.showErrorMessage = async (m: string) => void messages.push(m);
  });

  afterEach(() => {
    stub.commands.executeCommand = originalExecute;
    stub.window.showWarningMessage = originalWarn;
    stub.window.showErrorMessage = originalError;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const open = (file: string, renamedFrom?: string) =>
    new DiffOpener(new GitService()).open(
      stub.Uri.file(path.join(root, file)),
      { ref: sha, display: 'HEAD' },
      renamedFrom,
    );

  for (const [how, hint] of [
    ['given by the caller', 'old.txt'],
    ['found through git', undefined],
  ] as const) {
    it(`compares a renamed file with its old content, name ${how}`, async () => {
      git('mv', 'old.txt', 'new.txt');
      await open('new.txt', hint);
      const parts = decodeGitdiffUri(opened!.left);
      assert.strictEqual(parts.relPath, 'old.txt');
      assert.strictEqual(parts.workingPath, 'new.txt');
      assert.strictEqual(opened!.title, 'new.txt (vs HEAD)');
    });
  }

  it('ignores the old name when the target already has the current one', async () => {
    await open('old.txt', 'dir/only.txt');
    assert.strictEqual(decodeGitdiffUri(opened!.left).relPath, 'old.txt');
  });

  it('opens a deleted file against an empty side, even when its folder is gone', async () => {
    fs.rmSync(path.join(root, 'dir'), { recursive: true });
    await open('dir/only.txt');
    assert.deepStrictEqual(messages, []);
    assert.strictEqual(opened!.right.scheme, 'gitdiff');
    const right = decodeGitdiffUri(opened!.right);
    assert.strictEqual(right.relPath, 'dir/only.txt');
    const shown = await new GitService().showFileAtSha(right.repoRoot, right.ref, right.relPath);
    assert.strictEqual(shown.exists, false);
    assert.strictEqual(opened!.title, 'only.txt (deleted vs HEAD)');
  });

  it('opens nothing for a file that exists on neither side', async () => {
    const original = stub.window.showInformationMessage;
    stub.window.showInformationMessage = async (msg: string) => void messages.push(msg);
    try {
      await open('never.txt');
    } finally {
      stub.window.showInformationMessage = original;
    }
    assert.match(messages[0], /neither/);
    assert.strictEqual(opened, undefined);
  });

  it('does not scan for a rename when the caller knows there is none', async () => {
    fs.writeFileSync(path.join(root, 'added.txt'), 'new\n');
    const svc = new GitService();
    svc.listChangedPaths = async () => assert.fail('unexpected scan');
    await new DiffOpener(svc).open(
      stub.Uri.file(path.join(root, 'added.txt')),
      { ref: sha, display: 'HEAD' },
      null,
    );
    assert.deepStrictEqual(messages, []);
    assert.strictEqual(opened!.title, 'added.txt (new vs HEAD)');
  });

  it('keeps the editable side for a deleted file with unsaved edits', async () => {
    const file = path.join(root, 'old.txt');
    fs.unlinkSync(file);
    stub.workspace.textDocuments = [{ uri: stub.Uri.file(file), isDirty: true }];
    try {
      await open('old.txt');
    } finally {
      stub.workspace.textDocuments = [];
    }
    assert.strictEqual(opened!.right.scheme, 'file');
  });

  it('declines a folder and a symbolic link', async function () {
    await open('dir');
    assert.match(messages[0], /folder/);
    try {
      fs.symlinkSync('old.txt', path.join(root, 'link.txt'));
    } catch {
      this.skip(); // Windows without the privilege.
    }
    await open('link.txt');
    assert.match(messages[1], /symbolic link/);
    assert.strictEqual(opened, undefined);
  });

  it('reports a git failure instead of throwing', async () => {
    const svc = new GitService();
    svc.showFileAtSha = async () => {
      throw new Error('bad object');
    };
    const got = await new DiffOpener(svc).open(stub.Uri.file(path.join(root, 'old.txt')), {
      ref: sha,
      display: 'HEAD',
    });
    assert.strictEqual(got, undefined);
    assert.match(messages[0], /bad object/);
  });
});
