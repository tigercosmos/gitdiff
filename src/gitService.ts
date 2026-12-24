import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { execGit } from './util/exec';
import { classifyBlob, BlobKind } from './util/encoding';

/**
 * Parse `git diff --name-status -z` output. R/C entries carry an extra path
 * (R<score>NUL<old>NUL<new>); we keep only the new path.
 */
export function parseNameStatusZ(
  text: string,
): Array<{ relPath: string; status: 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U'; origPath?: string }> {
  if (!text) return [];
  const parts = text.split('\0');
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  const out: Array<{
    relPath: string;
    status: 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U';
    origPath?: string;
  }> = [];
  let i = 0;
  while (i < parts.length) {
    const code = parts[i++] ?? '';
    if (!code) continue;
    const head = code.charAt(0).toUpperCase();
    if (head === 'R' || head === 'C') {
      // Format: R<score>NUL<old>NUL<new>. Keep the new path as `relPath` but
      // retain the old path as `origPath` — a revert of a rename must restore
      // the old name, which is otherwise lost.
      const orig = parts[i++];
      const next = parts[i++];
      if (next != null) {
        out.push({
          relPath: next,
          status: head as 'R' | 'C',
          ...(orig ? { origPath: orig } : {}),
        });
      }
    } else {
      const file = parts[i++];
      if (file != null) {
        const norm: 'M' | 'A' | 'D' | 'T' | 'U' =
          head === 'M' || head === 'A' || head === 'D' || head === 'T' || head === 'U'
            ? (head as 'M' | 'A' | 'D' | 'T' | 'U')
            : 'M';
        out.push({ relPath: file, status: norm });
      }
    }
  }
  return out;
}

/** Lines added and deleted in one file, or `'binary'` when git counts no lines. */
export type LineCounts = { added: number; deleted: number } | 'binary';

/** One file of `git diff --numstat`. */
export interface NumstatEntry {
  relPath: string;
  counts: LineCounts;
}

/**
 * Parse `git diff --numstat -z` output. A plain entry is
 * `<added>\t<deleted>\t<path>NUL`; a rename or copy leaves the path empty
 * and appends `<old>NUL<new>NUL`. We keep the new path, matching
 * parseNameStatusZ. A binary file has `-` for both counts.
 */
export function parseNumstatZ(text: string): NumstatEntry[] {
  if (!text) return [];
  const parts = text.split('\0');
  const out: NumstatEntry[] = [];
  let i = 0;
  while (i < parts.length) {
    const head = parts[i++];
    if (!head) continue;
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(head);
    if (!m) continue;
    let relPath = m[3];
    if (relPath === '') {
      i++; // old path
      relPath = parts[i++] ?? '';
      if (!relPath) continue;
    }
    out.push({
      relPath,
      counts:
        m[1] === '-' || m[2] === '-'
          ? 'binary'
          : { added: Number(m[1]), deleted: Number(m[2]) },
    });
  }
  return out;
}

interface IndexEntry {
  mode: string;
  oid: string;
  stage: string;
  /** git ignores the working-tree file (skip-worktree or assume-unchanged). */
  hidden: boolean;
  path: string;
}

/** What reverting one file will discard, read before the user is asked. */
export interface RevertPlan {
  /** There is a file at the path, so its content will be lost. */
  onDisk: boolean;
  /** The index holds content of the file that is neither the target's nor HEAD's. */
  stagedDraft: boolean;
  /** Differs once any file or index entry that the revert touches has changed. */
  fingerprint: string;
}

export interface CommitInfo {
  shortSha: string;
  /** Full 40-char SHA, included so callers can match either form. */
  fullSha: string;
  subject: string;
  isoDate: string;
  author: string;
}

export interface BlameInfo {
  shortSha: string;
  fullSha: string;
  author: string;
  summary: string;
  /** Author time as Unix epoch seconds; 0 when absent (e.g. uncommitted). */
  authorTime: number;
  /** Author timezone offset as git emits it, e.g. "+0800"; '' when absent. */
  authorTz: string;
  /**
   * The file's path *at the blamed commit*, from the porcelain `filename`
   * line. Differs from the caller's current path when the line predates a
   * rename — callers opening `sha:path` must use this, not the live path.
   * '' when git omits it.
   */
  filename: string;
}

export interface BranchInfo {
  name: string;
  /** True for refs/remotes/* entries. */
  remote: boolean;
}

export interface ShowResult {
  exists: boolean;
  /** Raw bytes from `git show`. Empty when `exists` is false. */
  bytes: Buffer;
  kind: BlobKind;
}

/**
 * Decode git's C-quoted path form (`"src/caf\303\251.txt"`) back to a literal
 * UTF-8 path. git quotes paths with non-ASCII or control characters when
 * `core.quotePath` is on (the default); octal `\NNN` escapes are raw bytes that
 * must be reassembled and decoded as UTF-8. An unquoted value is returned as-is.
 */
export function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || raw[0] !== '"' || raw[raw.length - 1] !== '"') return raw;
  const body = raw.slice(1, -1);
  const simple: Record<string, number> = {
    a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92,
  };
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\') {
      for (const b of Buffer.from(body[i], 'utf8')) bytes.push(b);
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) {
      bytes.push(0x5c);
      break;
    }
    if (next >= '0' && next <= '7') {
      let oct = next;
      i++;
      for (let k = 0; k < 2 && body[i + 1] >= '0' && body[i + 1] <= '7'; k++) {
        oct += body[i + 1];
        i++;
      }
      bytes.push(parseInt(oct, 8) & 0xff);
    } else if (next in simple) {
      bytes.push(simple[next]);
      i++;
    } else {
      // Unknown escape — keep the backslash literally, don't consume `next`.
      bytes.push(0x5c);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * True iff both paths are the same filesystem entry (same device + inode).
 * Used to detect a case-only rename collision on case-insensitive filesystems,
 * where two differently-cased names share one inode. Uses `lstatSync`, NOT
 * `statSync`: for a renamed *symlink* whose old and new names point at the same
 * target, following the links would report the target's inode for both and
 * wrongly call them the same entry — leaving the new link behind. lstat
 * compares the link entries themselves. A missing side (or any error) is
 * treated as "not the same". (For a genuine case-only collision the two names
 * are one directory entry, so they share an inode under lstat too.)
 */
function isSameFsEntry(a: string, b: string): boolean {
  try {
    // bigint: Windows file IDs can exceed what a number holds exactly.
    const sa = fs.lstatSync(a, { bigint: true });
    const sb = fs.lstatSync(b, { bigint: true });
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

/** Equal except for letter case (and Unicode form, which macOS may change). */
function sameIgnoringCase(a: string, b: string): boolean {
  const fold = (s: string): string => s.normalize('NFC').toLowerCase();
  return fold(a) === fold(b);
}

/**
 * True when `a` and `b` are one file that a case-insensitive filesystem finds
 * under both names. The same inode alone does not prove it: a hard link has a
 * name of its own. Only then compare the names, since a filesystem has its own
 * rules for letter case (`Σ` and `ς` are one name to APFS, not to JavaScript).
 */
function isCaseAlias(repoRoot: string, a: string, b: string): boolean {
  const abs = path.join(repoRoot, a);
  if (!isSameFsEntry(abs, path.join(repoRoot, b))) return false;
  return fs.lstatSync(abs).nlink === 1 || sameIgnoringCase(a, b);
}

/**
 * `rel` as the disk spells it, which on a case-insensitive filesystem can be
 * another file's name: an untracked `foo` answers to a deleted `Foo`.
 */
async function nameOnDisk(repoRoot: string, rel: string): Promise<string> {
  const actual: string[] = [];
  for (const part of rel.split('/')) {
    const dir = path.join(repoRoot, ...actual);
    const names = await fs.promises.readdir(dir);
    const exact = names.some((n) => n.normalize('NFC') === part.normalize('NFC'));
    const alias = exact
      ? undefined
      : names.find((n) => isSameFsEntry(path.join(dir, n), path.join(dir, part)));
    actual.push(alias ?? part);
  }
  return actual.join('/');
}

/** True when the only thing below the folder `dir` is the file `rel`. */
async function holdsOnly(repoRoot: string, dir: string, rel: string): Promise<boolean> {
  if (!rel.startsWith(`${dir}/`)) return false;
  let cur = path.join(repoRoot, dir);
  for (const part of rel.slice(dir.length + 1).split('/')) {
    const names = await fs.promises.readdir(cur).catch(() => []);
    if (names.length !== 1 || names[0].normalize('NFC') !== part.normalize('NFC')) return false;
    cur = path.join(cur, part);
  }
  return true;
}

/**
 * Identifies the exact file at `abs`: the directory it is really in, its inode,
 * size and times. Undefined when nothing is there.
 */
async function fileIdentity(abs: string): Promise<string | undefined> {
  let st: fs.BigIntStats;
  try {
    st = await fs.promises.lstat(abs, { bigint: true });
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
  const dir = fs.realpathSync.native(path.dirname(abs));
  return [dir, st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('\0');
}

async function lstatIfPresent(p: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(p);
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

export function parseBlameLinePorcelain(text: string): BlameInfo | undefined {
  const lines = text.split(/\r?\n/);
  const first = lines[0]?.trim();
  if (!first) return undefined;

  const fullSha = first.split(/\s+/, 1)[0];
  if (!fullSha) return undefined;

  let author = '';
  let summary = '';
  let authorTime = 0;
  let authorTz = '';
  let filename = '';
  for (const line of lines) {
    // `author ` must be tested before the `author-*` keys: `'author-time'`
    // does not start with `'author '` (index 6 is '-', not a space), so the
    // order is unambiguous, but keep `author-time`/`author-tz` as their own
    // branches rather than nesting under a generic `author` prefix.
    if (line.startsWith('author ')) {
      author = line.slice('author '.length);
    } else if (line.startsWith('author-time ')) {
      const n = Number(line.slice('author-time '.length).trim());
      if (Number.isFinite(n)) authorTime = n;
    } else if (line.startsWith('author-tz ')) {
      authorTz = line.slice('author-tz '.length).trim();
    } else if (line.startsWith('summary ')) {
      summary = line.slice('summary '.length);
    } else if (line.startsWith('filename ')) {
      filename = unquoteGitPath(line.slice('filename '.length));
    }
  }

  return {
    fullSha,
    shortSha: fullSha.slice(0, 8),
    author: author || 'Unknown author',
    summary: summary || '(no commit subject)',
    authorTime,
    authorTz,
    filename,
  };
}

const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** git's well-known empty-tree object; used as a side that has no content. */
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** A path that git printed. Not `trim()`: outside Windows a name can end in any blank. */
function withoutNewline(stdout: Buffer): string {
  return stdout.toString('utf8').replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, '');
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Nearest directory at or above `dir` that exists. */
function nearestExistingDir(dir: string): string {
  let cur = dir;
  for (;;) {
    try {
      // A file here means that it took the name of a deleted directory.
      if (fs.statSync(cur).isDirectory()) return cur;
    } catch (err) {
      if (!isMissing(err)) return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
}

export class GitService {
  private gitPath(): string {
    const cfg = vscode.workspace.getConfiguration('gitdiff').get<string>('gitPath');
    const trimmed = cfg?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : 'git';
  }

  /**
   * Resolve the repo root that contains the given absolute file path.
   * Returns the canonical (realpath-resolved) path, since `git rev-parse
   * --show-toplevel` resolves symlinks. On macOS, `/var/folders/...` ↔
   * `/private/var/folders/...` is the common offender.
   */
  async repoRoot(absPath: string): Promise<string> {
    // `absPath` is usually a file, but the changed-files sidebar can hand us
    // the workspace folder itself (a directory) when no editor is active.
    // `path.dirname()` on a directory climbs above it — and for a worktree
    // nested in (or sibling to) the main repo that lands in the *wrong* repo,
    // so `--show-toplevel` resolves to the main repo instead of the worktree.
    // Use the path directly when it's a directory; only strip the basename
    // for files (or paths that don't exist yet, e.g. a not-yet-saved file).
    let dir = absPath;
    try {
      if (!fs.statSync(absPath).isDirectory()) {
        dir = path.dirname(absPath);
      }
    } catch (err) {
      // ENOENT: the path doesn't exist yet (e.g. an unsaved new file) — its
      // parent directory is the right place to resolve from. For any other
      // stat error (EACCES, …) the path *does* exist but we can't classify
      // it; climbing to the parent could resolve the *wrong* repo (a nested
      // worktree would resolve to its main repo), so leave `dir = absPath`
      // and let `git -C` surface the underlying error instead.
      // A deleted file's directory may be gone too, so keep climbing.
      if (isMissing(err)) {
        dir = nearestExistingDir(path.dirname(absPath));
      }
    }
    const result = await execGit(this.gitPath(), ['-C', dir, 'rev-parse', '--show-toplevel'], dir);
    return withoutNewline(result.stdout);
  }

  /**
   * repo-relative POSIX path. Canonicalizes the *containing directory* (so
   * macOS `/var` ↔ `/private/var` symlinks line up with `repoRoot`'s
   * realpath-resolved form), then re-appends the basename so a tracked
   * symlink file is compared as itself rather than as its target.
   *
   * Directory arguments (e.g. the workspace folder itself, passed when no
   * editor is active) are canonicalized *whole* — including a symlinked final
   * component — so a symlinked worktree folder lines up with `repoRoot` and
   * yields `''` when they're the same directory, rather than re-appending the
   * unresolved symlink basename and producing an outside-repo pathspec.
   */
  relPath(repoRoot: string, absFilePath: string): string {
    // Use realpathSync.native (not plain realpathSync): on Windows the legacy
    // implementation leaves 8.3 short names (RUNNER~1) and drive-letter case
    // as-is, whereas `repoRoot` comes from git's `--show-toplevel` already in
    // long-name form (…runneradmin…). path.relative() between the two then
    // climbs out of the repo ("../../…/RUNNER~1/…"). .native resolves both to
    // the same canonical long-name form so the relative path stays in-repo.
    try {
      if (fs.statSync(absFilePath).isDirectory()) {
        const canon = fs.realpathSync.native(absFilePath);
        return path.relative(repoRoot, canon).split(path.sep).join('/');
      }
    } catch {
      // Path doesn't exist yet (new file) — fall through to the file logic.
    }
    const dir = path.dirname(absFilePath);
    const base = path.basename(absFilePath);
    let canonDir = dir;
    try {
      // The directory may be gone (deleted file) or not exist yet (new one):
      // canonicalize the part that is there.
      const existing = nearestExistingDir(dir);
      canonDir = path.join(fs.realpathSync.native(existing), path.relative(existing, dir));
    } catch {
      // Unreadable parent; fall through with raw dir.
    }
    return path.relative(repoRoot, path.join(canonDir, base)).split(path.sep).join('/');
  }

  /**
   * Absolute path of the repo's git directory (`.git`, or for a linked
   * worktree its `…/.git/worktrees/<name>` dir). Used to watch HEAD/index for
   * state changes; a worktree's own gitdir is exactly where its HEAD and
   * index live, so this resolves correctly for worktrees too.
   */
  async gitDir(repoRoot: string): Promise<string> {
    const r = await execGit(this.gitPath(), ['rev-parse', '--absolute-git-dir'], repoRoot);
    return withoutNewline(r.stdout);
  }

  /**
   * Tip of the local or remote-tracking branch `name`, or undefined if there is
   * no such branch. Reads `refs/heads/<name>` and `refs/remotes/<name>` by their
   * full names: `git rev-parse <name>` prefers a tag of the same name. Also
   * decides whether a free-typed target gets branch semantics — i.e. follows
   * the tip on refresh — rather than being pinned the way tags and SHAs are.
   */
  async branchTip(repoRoot: string, name: string): Promise<string | undefined> {
    const trimmed = name.trim();
    // Like git, take a full SHA for the commit even if a branch has that name.
    if (!trimmed || trimmed.startsWith('-') || FULL_SHA_RE.test(trimmed)) return undefined;
    // git's longer names, for when `topic` alone would name something else:
    // `heads/topic`, or even `refs/heads/topic`. Any other `refs/…` is no branch.
    const isFull = trimmed.startsWith('refs/');
    const full = isFull ? trimmed : `refs/${trimmed}`;
    const refs = /^refs\/(heads|remotes)\//.test(full) ? [full] : [];
    if (!isFull) refs.push(`refs/heads/${trimmed}`, `refs/remotes/${trimmed}`);
    const tips = await Promise.all(
      refs.map(async (ref) => {
        const r = await execGit(
          this.gitPath(),
          ['show-ref', '--verify', '--hash', ref],
          repoRoot,
          { allowNonZero: true },
        );
        return r.code === 0 ? r.stdout.toString('utf8').trim() : undefined;
      }),
    );
    return tips.find((tip) => tip !== undefined);
  }

  /**
   * The branch `refs/remotes/<remote>/HEAD` points at, as a short name such
   * as `origin/main` — the remote's default branch as recorded by `git clone`
   * (or `git remote set-head`). Undefined when the symref is missing.
   */
  async remoteHead(repoRoot: string, remote = 'origin'): Promise<string | undefined> {
    const r = await execGit(
      this.gitPath(),
      ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`],
      repoRoot,
      { allowNonZero: true },
    );
    if (r.code !== 0) return undefined;
    const name = r.stdout.toString('utf8').trim();
    return name || undefined;
  }

  async listBranchesLocal(repoRoot: string): Promise<BranchInfo[]> {
    return this.listBranches(repoRoot, false);
  }

  async listBranchesRemote(repoRoot: string): Promise<BranchInfo[]> {
    return this.listBranches(repoRoot, true);
  }

  private async listBranches(repoRoot: string, remote: boolean): Promise<BranchInfo[]> {
    // `short` is `heads/topic` or `remotes/origin/topic` when plain `topic`
    // would name something else; `branchTip` understands both forms.
    const r = await execGit(
      this.gitPath(),
      ['for-each-ref', '--format=%(refname) %(refname:short)', remote ? 'refs/remotes' : 'refs/heads'],
      repoRoot,
    );
    return r.stdout
      .toString('utf8')
      .split('\n')
      .map((line) => line.trim().split(' '))
      // By full name: the short one of `refs/remotes/origin/HEAD` is `origin`.
      .filter(([ref, name]) => name && !(remote && /\/HEAD$/.test(ref)))
      .map(([, name]) => ({ name, remote }));
  }

  /**
   * List recent commits, optionally restricted to a path.
   * Records are NUL-terminated; fields within a record are NUL-separated:
   * `<fullSha>NUL<shortSha>NUL<subject>NUL<isoDate>NUL<author>`.
   */
  async listCommits(
    repoRoot: string,
    limit: number,
    relPath?: string,
  ): Promise<CommitInfo[]> {
    const args = [
      'log',
      '-z',
      '--pretty=format:%H%x00%h%x00%s%x00%cI%x00%an',
      '-n',
      String(limit),
    ];
    // Literal, so a name like `a[1].ts` doesn't also match `a1.ts`.
    if (relPath) args.push('--', `:(literal)${relPath}`);
    const r = await execGit(this.gitPath(), args, repoRoot);
    const text = r.stdout.toString('utf8');
    if (!text) return [];
    // Records are separated by a NUL appended to the last field of the
    // previous record. Trim a possible trailing NUL, then split.
    const trimmed = text.endsWith('\0') ? text.slice(0, -1) : text;
    const records = trimmed.split('\0');
    const commits: CommitInfo[] = [];
    for (let i = 0; i + 4 < records.length; i += 5) {
      commits.push({
        fullSha: records[i],
        shortSha: records[i + 1],
        subject: records[i + 2],
        isoDate: records[i + 3],
        author: records[i + 4],
      });
    }
    return commits;
  }

  async blameLine(
    repoRoot: string,
    relPath: string,
    line: number,
    ref?: string,
  ): Promise<BlameInfo | undefined> {
    if (!Number.isInteger(line) || line < 1) return undefined;
    if (ref?.startsWith('-')) {
      throw new Error(`GitDiff: refs cannot begin with '-' (got '${ref}').`);
    }

    // core.quotePath=false: emit the porcelain `filename` verbatim (UTF-8)
    // instead of C-quoting non-ASCII paths, so the value is usable as-is.
    const args = ['-c', 'core.quotePath=false', 'blame', '--line-porcelain', '-L', `${line},${line}`];
    if (ref) args.push(ref);
    args.push('--', relPath);

    const r = await execGit(this.gitPath(), args, repoRoot, { allowNonZero: true });
    if (r.code !== 0) return undefined;
    return parseBlameLinePorcelain(r.stdout.toString('utf8'));
  }

  async blameLineForContents(
    repoRoot: string,
    relPath: string,
    line: number,
    contents: string,
    ref?: string,
  ): Promise<BlameInfo | undefined> {
    if (!Number.isInteger(line) || line < 1) return undefined;
    if (ref?.startsWith('-')) {
      throw new Error(`GitDiff: refs cannot begin with '-' (got '${ref}').`);
    }

    const args = [
      '-c',
      'core.quotePath=false',
      'blame',
      '--line-porcelain',
      '--contents',
      '-',
      '-L',
      `${line},${line}`,
    ];
    if (ref) args.push(ref);
    args.push('--', relPath);

    const r = await execGit(this.gitPath(), args, repoRoot, {
      allowNonZero: true,
      input: contents,
    });
    if (r.code !== 0) return undefined;
    return parseBlameLinePorcelain(r.stdout.toString('utf8'));
  }

  /**
   * URL of the `origin` remote (falling back to the first configured remote),
   * or undefined when the repo has no remote. Used only to build web links —
   * never fed back into a git invocation, so a non-zero exit is non-fatal.
   */
  async remoteUrl(repoRoot: string): Promise<string | undefined> {
    const origin = await execGit(
      this.gitPath(),
      ['remote', 'get-url', 'origin'],
      repoRoot,
      { allowNonZero: true },
    );
    if (origin.code === 0) {
      const url = origin.stdout.toString('utf8').trim();
      if (url) return url;
    }
    // No `origin` — use whatever remote is configured first, if any.
    const list = await execGit(this.gitPath(), ['remote'], repoRoot, { allowNonZero: true });
    if (list.code !== 0) return undefined;
    const first = list.stdout.toString('utf8').split('\n').map((s) => s.trim()).filter(Boolean)[0];
    if (!first) return undefined;
    const other = await execGit(
      this.gitPath(),
      ['remote', 'get-url', '--end-of-options', first],
      repoRoot,
      { allowNonZero: true },
    );
    if (other.code !== 0) return undefined;
    const url = other.stdout.toString('utf8').trim();
    return url || undefined;
  }

  /**
   * Full SHA of `sha`'s first parent, or undefined for a root commit (no
   * parent). `sha` must already be a verified full SHA. Used to diff a commit
   * against its predecessor for a single file.
   */
  async parentSha(repoRoot: string, sha: string): Promise<string | undefined> {
    if (sha.startsWith('-')) {
      throw new Error(`GitDiff: refs cannot begin with '-' (got '${sha}').`);
    }
    const r = await execGit(
      this.gitPath(),
      ['rev-parse', '--verify', '--end-of-options', `${sha}^`],
      repoRoot,
      { allowNonZero: true },
    );
    if (r.code !== 0) return undefined;
    const out = r.stdout.toString('utf8').trim();
    return out || undefined;
  }

  /**
   * Verify that `ref` resolves to a commit object in this repo. Returns the
   * full 40-char SHA on success. Throws if the ref is invalid (typo,
   * deleted branch, etc.). Rejects `-`-prefixed input up front to prevent
   * any ref-as-option injection into downstream `git` calls.
   */
  async verifyRef(repoRoot: string, ref: string): Promise<string> {
    const trimmed = ref.trim();
    if (!trimmed) throw new Error('Empty ref');
    if (trimmed.startsWith('-')) {
      throw new Error(`GitDiff: refs cannot begin with '-' (got '${trimmed}').`);
    }
    const r = await execGit(
      this.gitPath(),
      ['rev-parse', '--verify', '--end-of-options', `${trimmed}^{commit}`],
      repoRoot,
      { allowNonZero: true },
    );
    if (r.code !== 0) {
      throw new Error(
        `GitDiff: '${trimmed}' is not a valid revision in this repository.`,
      );
    }
    return r.stdout.toString('utf8').trim();
  }

  /**
   * Returns true iff `relPath` exists in the tree of `ref`. Distinguishes
   * "path not present" (false) from other failures (which throw). Uses
   * `git ls-tree` so the empty tree at the ref doesn't get confused with
   * an invalid ref.
   *
   * The pathspec carries the `:(literal)` magic prefix so a path containing
   * fnmatch metacharacters (`*`, `?`, `[…]`) is matched verbatim. This keeps
   * the existence check in lock-step with the literal-pathspec `checkout`/`rm`
   * in `revertFileToRef`: `git checkout` DOES glob its pathspec while
   * `ls-tree`'s matching is more literal, so without this the gate and the
   * action it guards could disagree about which file(s) are involved — a
   * destructive mismatch for revert. (`:(literal)` is a no-op for ordinary
   * paths; the output still holds the plain path, so comparing it exactly works.)
   */
  async pathExistsAtRef(repoRoot: string, sha: string, relPath: string): Promise<boolean> {
    const entry = await this.treeEntry(repoRoot, sha, relPath);
    // A directory at `ref` is not the file: `git show` would print a listing,
    // and `git checkout` would restore everything below it.
    return entry !== undefined && entry.type !== 'tree';
  }

  private async treeEntry(
    repoRoot: string,
    sha: string,
    relPath: string,
  ): Promise<{ mode: string; type: string; oid: string } | undefined> {
    const r = await execGit(
      this.gitPath(),
      ['ls-tree', '-z', '--end-of-options', sha, '--', `:(literal)${relPath}`],
      repoRoot,
      { allowNonZero: true },
    );
    if (r.code !== 0) {
      // ls-tree against a verified SHA only fails for truly weird states.
      throw new Error(
        `GitDiff: failed to read tree at ${sha.slice(0, 8)}: ${r.stderr.toString('utf8').trim()}`,
      );
    }
    // NUL-terminated `<mode> <type> <oid>\t<path>`; the path must match exactly.
    for (const record of r.stdout.toString('utf8').split('\0')) {
      const tab = record.indexOf('\t');
      if (tab === -1 || record.slice(tab + 1) !== relPath) continue;
      const [mode, type, oid] = record.slice(0, tab).split(' ');
      return { mode, type, oid };
    }
    return undefined;
  }

  private async indexEntries(
    repoRoot: string,
    pathspecs: readonly string[],
  ): Promise<IndexEntry[]> {
    const r = await execGit(
      this.gitPath(),
      ['ls-files', '--stage', '-v', '-z', '--', ...pathspecs],
      repoRoot,
    );
    return r.stdout
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
      .map((record) => {
        const tab = record.indexOf('\t');
        const [tag, mode, oid, stage] = record.slice(0, tab).split(' ');
        // `S` is skip-worktree; a lowercase letter is assume-unchanged.
        const hidden = tag === 'S' || tag !== tag.toUpperCase();
        return { mode, oid, stage, hidden, path: record.slice(tab + 1) };
      });
  }

  /** Tracked files that sparse checkout, or the user, tells git not to look at. */
  async listSkipWorktreePaths(repoRoot: string): Promise<string[]> {
    const r = await execGit(this.gitPath(), ['ls-files', '-v', '-z'], repoRoot);
    return r.stdout
      .toString('utf8')
      .split('\0')
      .filter((record) => /^S /i.test(record))
      .map((record) => record.slice(2));
  }

  /**
   * Files changed between the working tree (staged + unstaged) and `ref`.
   * `ref` may be a branch, tag, or SHA — caller is responsible for ensuring
   * it has been verified upstream (the tree can re-verify periodically).
   * Returns repo-relative POSIX paths plus a one-letter status code.
   * For renames/copies, only the *new* path is returned with status R/C.
   */
  async listChangedPaths(
    repoRoot: string,
    ref: string,
  ): Promise<
    Array<{ relPath: string; status: 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U'; origPath?: string }>
  > {
    // Rename detection follows the user's `diff.renames` config (git's default
    // is on). When a rename is detected it arrives as a single `R` row carrying
    // `origPath`, which revert uses to restore the old name; when it is off the
    // same rename surfaces as separate A+D rows that each revert correctly. We
    // deliberately do NOT force `-M`: a rename `R` row makes the diff opener and
    // the blame providers (which derive the editable side's path from the diff's
    // left `gitdiff:` URI) assume the left and right share one repo path, and
    // pinning detection on regardless of config widened that coupling.
    const r = await execGit(
      this.gitPath(),
      ['diff', '--name-status', '-z', '--end-of-options', ref],
      repoRoot,
    );
    return parseNameStatusZ(r.stdout.toString('utf8'));
  }

  /**
   * Per-file added/deleted line counts between `ref` and the working tree.
   * Same diff (and the same `diff.renames` handling) as listChangedPaths, so
   * the paths line up with its rows.
   */
  async diffNumstat(repoRoot: string, ref: string): Promise<NumstatEntry[]> {
    const r = await execGit(
      this.gitPath(),
      ['diff', '--numstat', '-z', '--end-of-options', ref],
      repoRoot,
    );
    return parseNumstatZ(r.stdout.toString('utf8'));
  }

  /** Untracked files (excluding ignored), repo-relative POSIX paths. */
  async listUntrackedPaths(repoRoot: string): Promise<string[]> {
    const r = await execGit(
      this.gitPath(),
      ['ls-files', '--others', '--exclude-standard', '-z'],
      repoRoot,
    );
    return r.stdout.toString('utf8').split('\0').filter(Boolean);
  }

  /**
   * Absolute paths of every *live* worktree linked to this repo (including
   * the main worktree). Parses `git worktree list --porcelain`. Records are
   * blank-line separated; each starts with `worktree <path>` and may carry a
   * `prunable ...` line if the worktree's directory has been removed. We
   * skip prunable entries so a stale path doesn't masquerade as a real
   * worktree and end up hiding newly-created files at the same location.
   * Returns an empty list on older git versions that don't recognise the
   * command.
   */
  async listWorktrees(repoRoot: string): Promise<string[]> {
    const r = await execGit(
      this.gitPath(),
      ['worktree', 'list', '--porcelain'],
      repoRoot,
      { allowNonZero: true },
    );
    if (r.code !== 0) return [];
    // Drive a small state machine over lines: a `worktree <path>` line
    // starts a new record; subsequent attribute lines (`HEAD`, `branch`,
    // `prunable`, `locked`, …) belong to it. Splitting on blank lines is
    // brittle across git versions (and trailing-newline quirks); treating
    // every `worktree` line as a record boundary is robust.
    const out: string[] = [];
    let current: { path: string; prunable: boolean } | undefined;
    const flush = (): void => {
      if (current && !current.prunable) out.push(current.path);
    };
    // Split on \r?\n so a Windows CRLF doesn't leave a trailing \r that breaks
    // the exact-match attribute checks below (e.g. `prunable\r` !== `prunable`).
    for (const line of r.stdout.toString('utf8').split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        flush();
        current = { path: line.slice('worktree '.length), prunable: false };
      } else if (current && (line === 'prunable' || line.startsWith('prunable '))) {
        current.prunable = true;
      }
    }
    flush();
    return out;
  }

  /**
   * Make `relPath` in the working tree match its state at `ref`:
   *  - present at `ref` → restore its content with `git checkout`, which
   *    overwrites both the working tree and the index entry.
   *  - absent at `ref` (a working-tree/staged addition) → drop any staged
   *    entry and delete the file from disk, so the result matches `ref`.
   * `ref` should already be verified; `-`-prefixed input is rejected up front
   * to prevent ref-as-option injection.
   *
   * `renameFrom` is the file's path *at the target* when this row is a rename
   * (the sidebar keeps only the new path for an `R` entry). Restoring the
   * target state then means bringing back the old name as well as removing the
   * new one — otherwise the revert leaves the old path deleted. Pass it ONLY
   * for true renames: for a copy the old path is unrelated and may carry edits
   * the user did not ask to discard.
   *
   * Refuses, before touching anything, when the revert would destroy more than
   * the one file it is about — see `planRevert`. Pass the `fingerprint` of the
   * plan the user agreed to, and it also refuses if anything has changed since.
   */
  async revertFileToRef(
    repoRoot: string,
    ref: string,
    relPath: string,
    renameFrom?: string,
    agreed?: string,
  ): Promise<void> {
    const { atTarget, identity, own, plan, replaced } = await this.inspectRevert(repoRoot, ref, relPath, renameFrom);
    if (agreed !== undefined && plan.fingerprint !== agreed) {
      throw new Error('the file changed after you were asked. Check it and try again.');
    }
    const abs = path.join(repoRoot, relPath);
    // The steps below come after git calls. If something else has replaced the
    // file by then, leave the replacement alone.
    const assertUnchanged = async (): Promise<void> => {
      if ((await fileIdentity(abs)) !== identity) {
        throw new Error('the file changed while it was being reverted.');
      }
    };
    const removeConfirmed = async (): Promise<void> => {
      if (identity === undefined) return;
      try {
        if ((await fileIdentity(abs)) === undefined) return;
        await assertUnchanged();
        // Never recursive: this command is about one file.
        await fs.promises.rm(abs, { force: true });
      } catch (err) {
        // Locked, read-only or replaced: put its index entry back too, which
        // may be the only copy of a staged draft.
        await this.restoreIndexEntries(repoRoot, own);
        throw err;
      }
    };
    // A folder that allows no deletion would leave a rename reverted by half.
    if (!atTarget && !replaced && identity !== undefined) {
      await fs.promises.access(path.dirname(abs), fs.constants.W_OK);
    }
    // `:(literal)` pathspec magic: `--` only ends options, it does NOT disable
    // glob interpretation — a path containing `*`, `?`, or `[…]` would
    // otherwise match (and destructively revert/unstage) sibling files. The
    // prefix forces git to treat the whole string as a literal path.
    const literalPath = `:(literal)${relPath}`;
    if (renameFrom && renameFrom !== relPath) {
      // Rename revert: restore the old name from the target FIRST (so a failure
      // aborts before we delete anything), then drop the new path.
      await assertUnchanged();
      await execGit(
        this.gitPath(),
        ['checkout', ref, '--', `:(literal)${renameFrom}`],
        repoRoot,
      );
      // The checkout has already put the old file, or its folder, in the place
      // of the new one, in the index as well.
      if (replaced) return;
      // Index-only (`--cached`): drop the stale new-path entry. Safe to run
      // unconditionally — it never touches the working tree.
      await execGit(
        this.gitPath(),
        ['rm', '-f', '--cached', '--ignore-unmatch', '--', literalPath],
        repoRoot,
      );
      // Delete the new path from disk ONLY if it is a distinct filesystem entry
      // from the just-restored old path. A case-only rename (`Foo.ts` →
      // `foo.ts`) on a case-insensitive FS (default macOS/Windows) makes both
      // names the same inode, so deleting `relPath` would wipe the file the
      // checkout above just restored.
      if (!isCaseAlias(repoRoot, relPath, renameFrom)) await removeConfirmed();
      return;
    }
    if (atTarget) {
      await assertUnchanged();
      // No `--end-of-options` here: `git checkout` misparses it as a second
      // ref ("only one reference expected, 2 given"). The leading-`-` guard
      // above is what protects the ref from being read as an option; `--`
      // separates it from the pathspec.
      await execGit(this.gitPath(), ['checkout', ref, '--', literalPath], repoRoot);
      return;
    }
    // Not present at `ref`: a working-tree addition (tracked-but-new or
    // untracked). `--ignore-unmatch` keeps `rm` at exit 0 when the path was
    // never staged, so we do NOT pass `allowNonZero` — a real failure (index
    // lock, rejected pathspec) must throw and abort before we delete from
    // disk, rather than leaving the index and working tree out of sync.
    // `-f` overrides the staged-content safety check.
    await execGit(
      this.gitPath(),
      ['rm', '-f', '--cached', '--ignore-unmatch', '--', literalPath],
      repoRoot,
    );
    await removeConfirmed();
  }

  /**
   * Work out what reverting `relPath` would discard, so that the prompt can say
   * so. Throws if it would destroy something other than that file:
   *  - A directory at either path, on disk or in the index. Git lists an
   *    untracked nested repository as one row, and `git checkout` of a file
   *    replaces a directory that has taken its name — either way a whole tree,
   *    untracked work included, would go.
   *  - A file or symbolic link that has taken the name of a parent directory,
   *    on disk or only staged: the checkout would replace it.
   *  - A parent directory that is now a repository of its own.
   *  - For a rename, something new at the old name, on disk or only staged. The
   *    checkout would overwrite it, and it is not the file being reverted.
   *  - Another tracked file that a case-insensitive filesystem finds under the
   *    same name.
   *  - A file git was told not to look at: no diff shows the changes in it.
   *  - A name with U+FFFD, which is what bytes that are not valid UTF-8 decode
   *    to: the real file may be another one.
   */
  async planRevert(
    repoRoot: string,
    ref: string,
    relPath: string,
    renameFrom?: string,
  ): Promise<RevertPlan> {
    return (await this.inspectRevert(repoRoot, ref, relPath, renameFrom)).plan;
  }

  private async inspectRevert(
    repoRoot: string,
    ref: string,
    relPath: string,
    renameFrom: string | undefined,
  ): Promise<{
    plan: RevertPlan;
    /** The target has the file under its current name. */
    atTarget: boolean;
    /** The file's index entries. */
    own: IndexEntry[];
    /** `fileIdentity` of the file, as in the fingerprint. */
    identity: string | undefined;
    /** One of a rename's two names is a parent folder of the other. */
    replaced: boolean;
  }> {
    if (ref.startsWith('-')) {
      throw new Error(`GitDiff: refs cannot begin with '-' (got '${ref}').`);
    }
    const oldPath = renameFrom && renameFrom !== relPath ? renameFrom : undefined;
    const plan: RevertPlan = { onDisk: false, stagedDraft: false, fingerprint: '' };
    const seen: unknown[] = [];
    let atTarget = false;
    let identity: string | undefined;
    let relEntries: IndexEntry[] = [];
    let replaced = false;
    for (const p of oldPath === undefined ? [relPath] : [relPath, oldPath]) {
      if (p.includes('\uFFFD')) {
        throw new Error('its name may not be valid UTF-8. Revert it with git instead.');
      }
      const parents: string[] = [];
      for (let dir = path.posix.dirname(p); dir !== '.'; dir = path.posix.dirname(dir)) {
        const st = await lstatIfPresent(path.join(repoRoot, dir));
        // `git mv x/f x`: the file in the way is the one being reverted.
        if (st && dir === relPath && p === oldPath) {
          replaced = true;
          continue;
        }
        if (st && !st.isDirectory()) {
          throw new Error(
            `"${dir}" is no longer a folder, and reverting could overwrite what is there now.`,
          );
        }
        // Even if this repository tracks the file too: the folder's own
        // repository has the better claim to what is in it now.
        if (await lstatIfPresent(path.join(repoRoot, dir, '.git'))) {
          throw new Error(
            `"${dir}" is now a repository of its own, and "${p}" may be work that belongs to it.`,
          );
        }
        parents.push(dir);
      }
      const [target, staged] = await Promise.all([
        this.treeEntry(repoRoot, ref, p),
        this.indexEntries(repoRoot, [`:(literal)${p}`]),
      ]);
      const own = staged.filter((e) => e.path === p);
      if (target?.type === 'commit' || own.some((e) => e.mode === '160000')) {
        throw new Error(
          `"${p}" is a submodule. Use git: check out the commit you want inside it, then stage it.`,
        );
      }
      if (own.some((e) => e.hidden)) {
        throw new Error(
          `"${p}" is marked skip-worktree or assume-unchanged, so git may not show all the changes in it that reverting would discard. Clear the mark with "git update-index" first.`,
        );
      }
      // `git mv x x/y` leaves a folder at the old name, holding just the file
      // being reverted. The checkout then replaces nothing else.
      const madeWay = p === oldPath && (await holdsOnly(repoRoot, p, relPath));
      replaced ||= madeWay;
      const onDisk = await lstatIfPresent(path.join(repoRoot, p));
      if (onDisk?.isDirectory() && !madeWay) {
        throw new Error(
          `"${p}" is a folder (possibly a nested repository), and reverting would delete everything in it.`,
        );
      }
      if (staged.some((e) => e.path !== p && !(madeWay && e.path === relPath))) {
        throw new Error(`"${p}" is a folder with staged files, which reverting would discard.`);
      }
      const restored = target !== undefined && target.type !== 'tree';
      // While the index has the file itself, it has no file at a parent's name.
      if (restored && own.length === 0) {
        await this.assertParentsNotStaged(repoRoot, parents);
      }
      // The index finds a tracked file; the disk also finds an untracked one.
      const others = (await this.indexEntries(repoRoot, [`:(icase,literal)${p}`])).map(
        (e) => e.path,
      );
      if (restored && own.length === 0 && onDisk && !madeWay) {
        others.push(await nameOnDisk(repoRoot, p));
      }
      // The two names of a case-only rename are one file, as they should be.
      const alias = others.find(
        (o) => ![p, relPath, oldPath].includes(o) && isCaseAlias(repoRoot, o, p),
      );
      if (alias !== undefined) {
        throw new Error(
          `"${p}" and "${alias}" are the same file on this disk, so reverting one would overwrite the other.${
            own.length === 0 ? ` Revert or move "${alias}" first.` : ''
          }`,
        );
      }
      // Anything but the target's version, once and without a merge conflict.
      const differs = own.some(
        (e) => e.stage !== '0' || e.oid !== target?.oid || e.mode !== target.mode,
      );
      const id = await fileIdentity(path.join(repoRoot, p));
      seen.push(id, own, target);
      if (p === relPath) {
        identity = id;
        relEntries = own;
        atTarget = restored;
        plan.onDisk = onDisk !== undefined;
        if (differs) {
          // An unborn HEAD has no version of anything.
          const head = await this.treeEntry(repoRoot, 'HEAD', p).catch(() => undefined);
          plan.stagedDraft = own.some(
            (e) => e.stage !== '0' || e.oid !== head?.oid || e.mode !== head.mode,
          );
        }
        continue;
      }
      // On a case-insensitive filesystem a case-only rename leaves one entry
      // that answers to both names; that is the renamed file itself. When the
      // index still has the target's version, the deletion is just not staged.
      const newOnDisk = onDisk && !madeWay && !isCaseAlias(repoRoot, p, relPath);
      if (newOnDisk || differs) {
        throw new Error(
          `a different file now exists at its old name, "${p}"${newOnDisk ? '' : ' (staged)'}, and would be overwritten.`,
        );
      }
    }
    plan.fingerprint = JSON.stringify([ref, relPath, oldPath, seen, plan]);
    return { atTarget, identity, own: relEntries, plan, replaced };
  }

  private async restoreIndexEntries(repoRoot: string, entries: readonly IndexEntry[]): Promise<void> {
    if (entries.length === 0) return;
    await execGit(this.gitPath(), ['update-index', '-z', '--index-info'], repoRoot, {
      input: entries.map((e) => `${e.mode} ${e.oid} ${e.stage}\t${e.path}\0`).join(''),
    });
  }

  /** Throw if one of the folders `parents` is a file in the index. */
  private async assertParentsNotStaged(
    repoRoot: string,
    parents: readonly string[],
  ): Promise<void> {
    await Promise.all(
      parents.map(async (dir) => {
        // The exclusion leaves only an entry for `dir` itself, not the
        // (possibly many) files below it.
        const entries = await this.indexEntries(repoRoot, [
          `:(literal)${dir}`,
          `:(exclude,literal)${dir}/`,
        ]);
        if (entries.some((e) => e.path === dir)) {
          throw new Error(`"${dir}" is staged as a file, which reverting would discard.`);
        }
      }),
    );
  }

  /**
   * Read file bytes at a verified SHA. Caller distinguishes binary/text via
   * `kind`. Returns `exists: false` only when the path genuinely is not
   * present in the tree at this ref; any other failure throws.
   */
  async showFileAtSha(repoRoot: string, sha: string, relPath: string): Promise<ShowResult> {
    // Run the existence probe and the content read concurrently — this is on
    // the open-a-diff hot path, and two sequential git spawns double its
    // latency. `show` gets allowNonZero because it legitimately fails when the
    // path is absent at the ref; `pathExistsAtRef` decides which case we're in.
    // Without asking git: a SHA-256 repository has no object with this ID.
    if (sha === EMPTY_TREE_SHA) return { exists: false, bytes: Buffer.alloc(0), kind: 'text' };
    const [exists, r] = await Promise.all([
      this.pathExistsAtRef(repoRoot, sha, relPath),
      execGit(
        this.gitPath(),
        ['show', '--end-of-options', `${sha}:${relPath}`],
        repoRoot,
        { allowNonZero: true },
      ),
    ]);
    if (!exists) {
      return { exists: false, bytes: Buffer.alloc(0), kind: 'text' };
    }
    if (r.code !== 0) {
      throw new Error(
        `GitDiff: git show failed for ${relPath} at ${sha.slice(0, 8)}: ${r.stderr
          .toString('utf8')
          .trim()}`,
      );
    }
    const kind = classifyBlob(r.stdout);
    return { exists: true, bytes: r.stdout, kind };
  }
}
