import * as assert from 'assert';
import * as path from 'path';

// `workspacePath.ts` imports `vscode` at module load time. Stub it before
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
const { contains, remapPath, samePath } = require('../../src/util/workspacePath');

describe('remapPath', () => {
  it('matches git-style forward slashes and drive case on Windows', () => {
    const mounts = [{ real: 'C:\\work\\repo', shown: 'c:\\link' }];
    assert.strictEqual(
      remapPath('c:/work/repo/src/a.ts', mounts, path.win32),
      'c:\\link\\src\\a.ts',
    );
  });

  it('maps through a folder above the repo', () => {
    const mounts = [{ real: '/projects', shown: '/ws' }];
    assert.strictEqual(remapPath('/projects/app/a.ts', mounts, path.posix), '/ws/app/a.ts');
  });

  it('prefers the deepest folder that holds the file, in any order', () => {
    const outer = { real: '/repo', shown: '/alias' };
    const inner = { real: '/repo/pkg', shown: '/ws' };
    for (const mounts of [[outer, inner], [inner, outer]]) {
      assert.strictEqual(remapPath('/repo/pkg/a.ts', mounts, path.posix), '/ws/a.ts');
      assert.strictEqual(remapPath('/repo/b.ts', mounts, path.posix), '/alias/b.ts');
    }
  });

  it('returns undefined for a file no folder holds', () => {
    const mounts = [{ real: '/repo/pkg', shown: '/ws' }];
    assert.strictEqual(remapPath('/repo/pkg2/a.ts', mounts, path.posix), undefined);
  });
});

describe('samePath', () => {
  it('ignores separators and case on Windows only', () => {
    assert.strictEqual(samePath('C:/work/repo', 'c:\\work\\Repo', path.win32), true);
    assert.strictEqual(samePath('/work/repo', '/work/Repo', path.posix), false);
  });
});

describe('contains', () => {
  it('accepts names that merely begin with two dots', () => {
    assert.strictEqual(contains('/repo', '/repo/..notes', path.posix), true);
    assert.strictEqual(contains('/repo', '/other', path.posix), false);
    assert.strictEqual(contains('/repo', '/', path.posix), false);
  });
});
