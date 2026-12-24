import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

/** A directory the workspace shows as `shown`, whose physical path is `real`. */
export interface Mount {
  real: string;
  shown: string;
}

export function canonicalize(p: string): string {
  try {
    // .native (not plain realpathSync) so Windows 8.3 short names and
    // drive-letter case resolve to the same canonical long-name form as the
    // git-sourced paths these are compared against.
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** Same path, however it is spelled: on Windows, `C:/repo` and `c:\repo` are. */
export function samePath(a: string, b: string, p: path.PlatformPath = path): boolean {
  return p.relative(a, b) === '';
}

/** True when `child` is `parent` or lies under it. */
export function contains(parent: string, child: string, p: path.PlatformPath = path): boolean {
  const rel = p.relative(parent, child);
  // Not a bare `..` prefix test: `..notes` is a legal name inside `parent`.
  return rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}

/**
 * Rewrite a physical path to the one the deepest matching mount shows.
 * Compares through `path.relative`, not string equality: on Windows git prints
 * `C:/repo` where the filesystem API returns `C:\repo`.
 */
export function remapPath(
  absPath: string,
  mounts: readonly Mount[],
  p: path.PlatformPath = path,
): string | undefined {
  let best: Mount | undefined;
  for (const m of mounts) {
    if (!contains(m.real, absPath, p)) continue;
    if (!best || contains(best.real, m.real, p)) best = m;
  }
  return best && p.join(best.shown, p.relative(best.real, absPath));
}

/**
 * Git reports physical paths, while VS Code keeps the path a folder was opened
 * by. When a symlink separates the two, opening the physical path gives the
 * editor a second URI for a file Explorer already has open.
 *
 * Resolves to a function that maps a physical path inside `repoRoot` to the URI
 * the workspace uses for it, or `undefined` when the workspace does not show it.
 */
export async function workspaceUriMapper(
  repoRoot: string,
): Promise<(absPath: string) => vscode.Uri | undefined> {
  const root = canonicalize(repoRoot);
  const folders = (vscode.workspace.workspaceFolders ?? [])
    .filter((f) => f.uri.scheme === 'file')
    .map((f) => f.uri.fsPath);
  const folderMounts = folders.map((shown) => ({ real: canonicalize(shown), shown }));
  // Look for links only if some file in the repo might not be in any folder.
  const linkMounts = folderMounts.some((m) => contains(m.real, root))
    ? []
    : (await Promise.all(folders.map(linksIn))).flat();
  return (absPath) => {
    if (!contains(repoRoot, absPath)) return undefined;
    const uri = vscode.Uri.file(absPath);
    if (vscode.workspace.getWorkspaceFolder(uri)) return uri;
    const real = path.join(root, path.relative(repoRoot, absPath));
    // A folder comes before a link: the link is a second route to its files.
    const shown = remapPath(real, folderMounts) ?? remapPath(real, linkMounts);
    return shown === undefined ? undefined : vscode.Uri.file(shown);
  };
}

const LINKS_TTL_MS = 10_000;
const linkCache = new Map<string, { links: Promise<Mount[]>; expires: number }>();

/**
 * Symlinks directly inside `folder`. One level only, the depth at which VS
 * Code's git extension looks for repositories by default. Cached briefly, since
 * opening several diffs in a row would otherwise list the folder each time.
 */
function linksIn(folder: string): Promise<Mount[]> {
  const now = Date.now();
  for (const [key, entry] of linkCache) if (entry.expires <= now) linkCache.delete(key);
  const hit = linkCache.get(folder);
  if (hit) return hit.links;
  const links = readLinks(folder).catch(() => []);
  linkCache.set(folder, { links, expires: now + LINKS_TTL_MS });
  return links;
}

async function readLinks(folder: string): Promise<Mount[]> {
  const entries = await fs.promises.readdir(folder, { withFileTypes: true });
  const mounts = await Promise.all(
    entries
      .filter((e) => e.isSymbolicLink())
      .map(async (e) => {
        const shown = path.join(folder, e.name);
        // A dangling link leads nowhere.
        const real = await fs.promises.realpath(shown).catch(() => undefined);
        return real === undefined ? undefined : { real, shown };
      }),
  );
  return mounts.filter((m): m is Mount => m !== undefined);
}
