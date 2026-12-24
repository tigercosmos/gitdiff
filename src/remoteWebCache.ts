import type { GitService } from './gitService';
import { parseRemoteWebBase, type RemoteWeb } from './util/gitRemote';

/**
 * Cached lookup of a repo's remote as a browsable web base. Entries expire:
 * nothing reports a remote being added or changed, and links must not stay
 * missing, or point at the old host, for the rest of the session.
 */
export class RemoteWebCache {
  private static readonly TTL_MS = 60_000;
  private readonly entries = new Map<
    string,
    { value: Promise<RemoteWeb | undefined>; expires: number }
  >();

  constructor(private readonly git: Pick<GitService, 'remoteUrl'>) {}

  get(repoRoot: string): Promise<RemoteWeb | undefined> {
    const now = Date.now();
    for (const [key, entry] of this.entries) if (entry.expires <= now) this.entries.delete(key);
    const hit = this.entries.get(repoRoot);
    if (hit) return hit.value;
    // Best-effort (links only): swallow any failure so a hover never breaks on
    // a repo without a usable remote.
    const value = Promise.resolve()
      .then(() => this.git.remoteUrl(repoRoot))
      .then((url) => (url ? parseRemoteWebBase(url) : undefined))
      .catch(() => undefined);
    this.entries.set(repoRoot, { value, expires: now + RemoteWebCache.TTL_MS });
    return value;
  }

  clear(): void {
    this.entries.clear();
  }
}
