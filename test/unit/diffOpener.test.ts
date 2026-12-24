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

  it('maps through a link in a workspace folder to a subfolder of the repo', async () => {
    const ws = path.join(base, 'ws');
    fs.mkdirSync(ws);
    fs.symlinkSync(path.join(root, 'pkg'), path.join(ws, 'pkg-link'));
    const got = await open([ws], path.join(root, 'pkg/a.txt'));
    assert.strictEqual(got.right, path.join(ws, 'pkg-link/a.txt'));
  });

  it('keeps both names of a rename under the folder that shows the file', async () => {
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
