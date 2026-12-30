import * as os from 'os';
import * as path from 'path';
import * as M from 'minimatch';
import { canonicalize, contains } from './workspacePath';

export interface GlobMatcher {
  test(repoRelPath: string): boolean;
}

export interface GlobOptions {
  /**
   * In an include list, a folder limits the names next to it: `../repo/src, *.ts`
   * is the `*.ts` files in that folder. In an exclude list, each pattern counts
   * by itself. Defaults to `exclude`.
   */
  kind?: 'include' | 'exclude';
  /** The folder that `./` and `../` patterns start from. */
  repoRoot?: string;
  /** Defaults to what VS Code does for local files: only Linux is case-sensitive. */
  ignoreCase?: boolean;
}

/**
 * Compile a comma-separated pattern list the way VS Code Search compiles its
 * "files to include" / "files to exclude" inputs (`QueryBuilder.parseSearchPaths`
 * in the VS Code source). The inputs take globs only: no regular expressions,
 * and plain text is a whole file or folder name, not a substring.
 *
 *  - `name`, `a/b`, `*.ts` match at any depth, as a file or as a folder with
 *    everything below it. A trailing slash changes nothing.
 *  - A leading dot stands for a suffix: `.ts` means `*.ts`.
 *  - `./x`, `../x`, `~/x` and absolute paths match only at that location.
 *
 * Returns undefined when the input is empty, so callers can short-circuit
 * (no matcher == no filter). Throws on a malformed pattern, with a message for
 * the user.
 */
export function compilePatterns(
  input: string | undefined,
  options: GlobOptions = {},
): GlobMatcher | undefined {
  // VS Code takes every backslash as a separator, never as an escape.
  const segments = splitPatterns((input ?? '').replace(/\\/g, '/')).map(untildify);
  if (segments.length === 0) return undefined;

  const {
    repoRoot = path.resolve('/'),
    ignoreCase = process.platform !== 'linux',
    kind = 'exclude',
  } = options;
  const opts = { repoRoot, ignoreCase, kind };
  const paths = segments.filter(isSearchPath);
  const names = segments.filter((s) => !isSearchPath(s)).map((s) => anywhereTest(s, opts));
  const limit = kind === 'include' && paths.length > 0;
  const tests = paths.map((s) => searchPathTest(s, opts, limit ? names : []));
  return { test: anyOf(limit ? tests : [...tests, ...names]) };
}

type PathTest = (repoRelPath: string) => boolean;

function anyOf(tests: PathTest[]): PathTest {
  return (p) => tests.some((matches) => matches(p));
}

function anywhereTest(segment: string, opts: Required<GlobOptions>): PathTest {
  let p = segment.replace(/\/+$/, '');
  if (p.startsWith('.')) p = '*' + p;
  const [glob, below] = [`**/${p}`, `**/${p}/**`].map((g) => g.replace(/\*\*\/\*\*/g, '**'));
  return globTest(glob, below, opts);
}

/**
 * `../repo/src/*.ts` → the folder `../repo/src`, and the glob `*.ts` inside it.
 * A file in the folder passes if it matches the glob or one of `names`, or if
 * there is neither.
 */
function searchPathTest(
  segment: string,
  opts: Required<GlobOptions>,
  names: PathTest[],
): PathTest {
  // `./x` is the glob `x` in the root. A lone `.` is a name that no file has.
  const inRoot = /^\.(\/|$)/.test(segment);
  const p = segment.replace(/^\.\//, '');
  const globAt = p.search(/[*?{}()[\]]/);
  const split = inRoot ? 0 : globAt === -1 ? p.length : p.lastIndexOf('/', globAt) + 1;
  const glob = p.slice(split).replace(/\/+$/, '');
  const below = glob.endsWith('**') ? glob : `${glob}/**`;
  const tests = glob ? [globTest(glob, below, opts), ...names] : names;
  const inFolder = tests.length > 0 ? anyOf(tests) : () => true;
  if (inRoot) return inFolder;

  const realRoot = canonicalize(opts.repoRoot);
  const folder = physicalPath(path.resolve(opts.repoRoot, p.slice(0, split)), realRoot);
  if (contains(folder, realRoot)) {
    const above = toSlashes(path.relative(folder, realRoot));
    return (relPath) => inFolder(above ? `${above}/${relPath}` : relPath);
  }
  if (!contains(realRoot, folder)) return () => false;
  // Not `path.relative` per file: on Windows it always ignores the case.
  const fold = (s: string): string => (opts.ignoreCase ? s.toLowerCase() : s);
  const prefix = fold(toSlashes(path.relative(realRoot, folder)));
  return (relPath) => {
    const rel = fold(relPath);
    if (rel === prefix) return tests.length === 0;
    return rel.startsWith(prefix + '/') && inFolder(rel.slice(prefix.length + 1));
  };
}

/**
 * Git reports physical paths, but the user can type a path through a symlink
 * that leads into the repo. Resolves only that link: a link inside the repo is
 * a changed file of its own.
 */
function physicalPath(p: string, realRoot: string): string {
  const parent = path.dirname(p);
  if (parent !== p) {
    const real = physicalPath(parent, realRoot);
    if (contains(realRoot, real)) return path.join(real, path.basename(p));
  }
  return canonicalize(p);
}

function toSlashes(p: string): string {
  return p.split(path.sep).join('/');
}

/**
 * Tests a glob, and the one that VS Code adds for the contents of a folder. For
 * `src**` the two are the same, but an excluded folder goes with its contents.
 */
function globTest(
  glob: string,
  below: string,
  { ignoreCase, kind }: Required<GlobOptions>,
): PathTest {
  const globs = [glob, kind === 'exclude' ? `${glob}/**` : below];
  const matchers = globs.map(
    (glob) =>
      new M.Minimatch(unwrapSingleBraces(glob), {
        dot: true,
        nocase: ignoreCase,
        // `**.ts` has no slash, so it applies to the file name.
        matchBase: glob.startsWith('**'),
        // VS Code globs do not have this syntax.
        noext: true,
        nocomment: true,
        nonegate: true,
      }),
  );
  return (p) => matchers.some((m) => m.match(p));
}

/** `*.{ts}` → `*.ts`: minimatch takes braces around a single choice literally. */
function unwrapSingleBraces(glob: string): string {
  return glob.replace(/(\[[^\]]*\])|\{([^{},]*)\}/g, (_all, brackets, choice) => brackets ?? choice);
}

/** An absolute path, or one that starts with `./` or `../`. */
function isSearchPath(segment: string): boolean {
  return path.isAbsolute(segment) || /^\.\.?(\/|$)/.test(segment);
}

function untildify(segment: string): string {
  return segment.replace(/^~(?=$|\/)/, () => toSlashes(os.homedir()));
}

function malformed(pattern: string, missing: string): Error {
  return new Error(`Invalid file pattern: "${pattern.trim()}" has no ${missing}.`);
}

/** Split on the commas that are not inside `{a,b}` or `[a,b]`. */
function splitPatterns(input: string): string[] {
  const out: string[] = [];
  let braces = 0;
  let inBrackets = false;
  let cur = '';
  for (const ch of input) {
    if (ch === ',' && braces === 0 && !inBrackets) {
      out.push(cur);
      cur = '';
      continue;
    }
    if (inBrackets) inBrackets = ch !== ']';
    else if (ch === '[') inBrackets = true;
    else if (ch === '{') braces++;
    else if (ch === '}') braces--;
    cur += ch;
    if (braces < 0) throw malformed(cur, 'opening "{"');
  }
  out.push(cur);
  if (inBrackets) throw malformed(cur, 'closing "]"');
  if (braces > 0) throw malformed(cur, 'closing "}"');
  return out.map((s) => s.trim()).filter((s) => s.length > 0);
}
