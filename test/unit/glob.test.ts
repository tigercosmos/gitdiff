import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { GlobOptions } from '../../src/util/glob';

// Loads `vscode` through workspacePath.ts. Same stub pattern as the other unit tests.
const Module = require('module');
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request: string, ...rest: unknown[]) {
  if (request === 'vscode') {
    return require.resolve('./_vscode-stub-full');
  }
  return originalResolve.call(this, request, ...rest);
};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { compilePatterns } = require('../../src/util/glob') as typeof import('../../src/util/glob');

/**
 * The expected values follow VS Code Search 1.151: `QueryBuilder.parseSearchPaths`
 * and the ripgrep it runs.
 */
describe('compilePatterns', () => {
  /** Of `paths`, those the pattern matches. */
  function matched(pattern: string, paths: string[], options?: GlobOptions): string[] {
    const m = compilePatterns(pattern, options);
    assert.ok(m, 'expected a matcher');
    return paths.filter((p) => m.test(p));
  }
  function check(pattern: string, yes: string[], no: string[], options?: GlobOptions): void {
    assert.deepStrictEqual(matched(pattern, [...yes, ...no], options), yes, pattern);
  }

  it('returns undefined for empty / whitespace input', () => {
    for (const input of [undefined, '', '   ', ',,']) {
      assert.strictEqual(compilePatterns(input), undefined);
    }
  });

  it('matches a plain name as a whole file or folder name at any depth', () => {
    check(
      'node_modules',
      ['node_modules', 'foo/node_modules', 'node_modules/sub/x', 'a/node_modules/b.ts'],
      ['vendor/lib.ts', 'my_node_modules/x'],
    );
    check('README.md', ['README.md', 'docs/README.md'], ['README.txt', 'README.md.bak']);
  });

  it('does not match a plain name as a substring; wildcards do that', () => {
    check('auth', ['auth/login.go'], ['middleware/third_party_auth.go', 'auth.go']);
    check('*auth*', ['auth/login.go', 'middleware/third_party_auth.go', 'my_auths/x.go'], ['a.go']);
  });

  it('matches a path with slashes at any depth, as a file or a folder', () => {
    check('foo/bar', ['foo/bar', 'foo/bar/q.c', 'x/foo/bar/q.c'], ['foo/x/bar', 'afoo/bar']);
    check('src/*.ts', ['src/a.ts', 'other/src/b.ts'], ['src/deep/a.ts']);
  });

  it('ignores a trailing slash', () => {
    check('src/', ['src/a.ts', 'src/deep/file.ts', 'other/src/a.ts'], ['srcs/a.ts']);
  });

  it('matches wildcards without a slash at any depth', () => {
    check('*.ts', ['a.ts', 'src/foo.ts', 'deep/sub/x.ts', 'gen.ts/k.py'], ['a.js']);
    check('**/*.ts', ['a.ts', 'src/a.ts'], ['a.js']);
    check('**.ts', ['a.ts', 'src/a.ts'], ['a.js']);
    check('x?.c', ['x1.c', 'a/x2.c'], ['x.c', 'x12.c']);
    check('x[!1].c', ['x2.c'], ['x1.c']);
  });

  it('treats a leading dot as a suffix', () => {
    check('.ts', ['a.ts', 'src/b.ts'], ['a.tsx']);
    check('.env', ['.env', 'config/.env', 'prod.env'], ['.env.local']);
  });

  it('anchors ./ patterns at the repo root', () => {
    check('./src', ['src/a.ts', 'src/deep/b.ts'], ['other/src/b.ts', 'srcs/a.ts']);
    check('./*.ts', ['a.ts'], ['src/a.ts']);
    check('./src/*.ts', ['src/a.ts'], ['src/deep/a.ts', 'other/src/a.ts']);
    check('./src/**/*.ts', ['src/a.ts', 'src/deep/a.ts'], ['a.ts']);
    check('./', ['a.ts', 'src/a.ts'], []);
    check('./src/**.ts', ['src/a.ts'], ['src/deep/a.ts']);
    check('.\\src\\*.ts', ['src/a.ts'], ['src/deep/a.ts']);
  });

  it('resolves absolute, ../ and ~ patterns', () => {
    const repoRoot = path.join(os.homedir(), 'work', 'repo');
    const no = ['other/src/a.ts'];
    check(path.join(repoRoot, 'src'), ['src/a.ts'], no, { repoRoot });
    check(path.join(repoRoot, 'src') + '/*.ts', ['src/a.ts'], [...no, 'src/x/b.ts'], { repoRoot });
    check('../repo/src', ['src/a.ts'], no, { repoRoot });
    check('~/work/repo/src', ['src/a.ts'], no, { repoRoot });
    check('..', ['src/a.ts', ...no], [], { repoRoot });
    check('../elsewhere', [], ['src/a.ts', ...no], { repoRoot });
    check('/src', [], ['src/a.ts', ...no], { repoRoot });
    check('../repo/*.ts', ['a.ts'], ['src/a.ts'], { repoRoot });
    check('../*/src', ['src/a.ts'], no, { repoRoot });
  });

  it('limits the names in an include list to the folders in it', () => {
    const repoRoot = path.resolve('/absent/repo');
    const list = `${path.join(repoRoot, 'src')}, *.ts`;
    check(list, ['src/a.ts'], ['src/a.md', 'lib/b.ts'], { repoRoot, kind: 'include' });
    check(list, ['src/a.md', 'lib/b.ts'], ['lib/b.md'], { repoRoot, kind: 'exclude' });
    check('./src, *.ts', ['src/a.md', 'lib/b.ts'], ['lib/b.md'], { kind: 'include' });
    check('./, *.ts', ['lib/b.ts'], ['lib/b.md'], { kind: 'include' });
  });

  it('resolves an absolute pattern through a symlink that leads into the repo', function () {
    const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gitdiff-glob-')));
    try {
      const repoRoot = path.join(tmp, 'real');
      fs.mkdirSync(path.join(repoRoot, 'pkg'), { recursive: true });
      const link = path.join(tmp, 'link');
      try {
        fs.symlinkSync(repoRoot, link, 'junction');
      } catch {
        this.skip();
      }
      // `gone` does not exist: a deleted file is a changed file too.
      check(path.join(link, 'gone', 'a.ts'), ['gone/a.ts'], ['pkg/a.ts'], { repoRoot });
      check(path.join(link, 'pkg') + '/*.ts', ['pkg/a.ts'], ['a.ts'], { repoRoot });
      // A link inside the repo is a changed file itself, not what it leads to.
      fs.symlinkSync(path.join(repoRoot, 'pkg'), path.join(repoRoot, 'inner'), 'junction');
      check(path.join(link, 'inner'), ['inner'], ['pkg/a.ts'], { repoRoot });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('excludes a folder with its contents, also for a name that ends in **', () => {
    for (const pattern of ['./build**', 'build**']) {
      check(pattern, ['build.md', 'build-out/a/b.js'], ['src/a.ts'], { kind: 'exclude' });
      check(pattern, ['build.md'], ['build-out/a/b.js', 'src/a.ts'], { kind: 'include' });
    }
  });

  it('includes the contents of a folder for a name that ends in **/**', () => {
    check('build**/**', ['build-out/a/b.js'], ['src/a.ts'], { kind: 'include' });
  });

  it('takes a backslash as a separator', () => {
    check('src\\*.ts', ['src/a.ts', 'lib/src/b.ts'], ['a.ts', 'src/deep/a.ts']);
    check('src\\', ['src/a.ts'], ['a.ts']);
  });

  it('matches no file with a lone dot', () => {
    check('.', [], ['a.ts', 'src/a.ts', '.env']);
    check('./.', [], ['a.ts', 'src/a.ts', '.env']);
  });

  it('follows the letter case of the file system', () => {
    check('*.TS', ['a.ts'], [], { ignoreCase: true });
    check('*.TS', [], ['a.ts'], { ignoreCase: false });
    check('./SRC', ['src/a.ts'], [], { ignoreCase: true });
    check('./SRC', [], ['src/a.ts'], { ignoreCase: false });
    const repoRoot = path.resolve('/absent/repo');
    check(path.join(repoRoot, 'SRC'), ['src/a.ts'], [], { repoRoot, ignoreCase: true });
    check(path.join(repoRoot, 'SRC'), [], ['src/a.ts'], { repoRoot, ignoreCase: false });
    const linux = process.platform === 'linux';
    assert.strictEqual(compilePatterns('*.TS')!.test('a.ts'), !linux);
  });

  it('treats comma-separated patterns as a union', () => {
    check(
      '*.ts, *.tsx,**/*.md,,',
      ['a.ts', 'Component.tsx', 'docs/note.md'],
      ['image.png'],
    );
  });

  it('keeps commas inside braces and brackets', () => {
    check('*.{ts,tsx}', ['a.ts', 'src/deep/x.tsx'], ['a.js']);
    check('{src,{lib,auth}}/*, x.md', ['src/a', 'lib/a', 'auth/a', 'x.md'], ['web/a']);
    check('[a,b].ts', ['a.ts', 'b.ts'], ['c.ts']);
    check('*.{ts}', ['a.ts'], ['a.{ts}']);
    check('x[{].ts, *.md', ['x{.ts', 'a.md'], ['x.ts']);
    check('[{}].ts', ['{.ts', '}.ts'], ['[].ts', 'a.ts']);
  });

  it('takes syntax that VS Code globs lack literally', () => {
    check('!a.ts', ['!a.ts'], ['a.ts', 'b.ts']);
    check('#a.md', ['#a.md'], ['a.md']);
    check('+(a|b).ts', ['+(a|b).ts'], ['a.ts', 'aa.ts']);
    check('(group)', ['app/(group)/page.tsx'], ['app/group/page.tsx']);
  });

  it('throws on an unmatched brace or an unclosed bracket', () => {
    assert.throws(() => compilePatterns('a, *.{ts'), /"\*\.\{ts" has no closing "}"/);
    assert.throws(() => compilePatterns('*.ts, foo}'), /"foo}" has no opening "{"/);
    assert.throws(() => compilePatterns('[ab'), /"\[ab" has no closing "]"/);
  });
});
