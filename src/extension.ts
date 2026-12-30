import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { EMPTY_TREE_SHA, GitService, type RevertPlan } from './gitService';
import { GitShowProvider, GITDIFF_SCHEME } from './gitShowProvider';
import { ActiveDiffTracker } from './activeDiffTracker';
import { DiffOpener } from './diffOpener';
import { multiDiffAvailable, planAllChanges, ChangeEntry } from './allChanges';
import { RefPicker, type PickedRef } from './refPicker';
import { decodeGitdiffUri, encodeGitdiffUri } from './util/uri';
import { isBehindSymlink, samePath, workspaceUriMapper } from './util/workspacePath';
import { ChangedFilesProvider, ChangedFile, VIEW_ID } from './changedFilesProvider';
import { BlameHoverProvider } from './blameHoverProvider';
import { CurrentLineBlameController } from './currentLineBlame';
import { OPEN_COMMIT_DIFF_COMMAND } from './blameFormat';

export interface GitDiffExports {
  /** Internal — exposed only so integration tests can inspect filter state. */
  readonly changedFiles: ChangedFilesProvider;
  /** Internal — exposed so integration tests can read the inline blame
   *  annotation, which has no public read-back through the VS Code API. */
  readonly lineBlame: CurrentLineBlameController;
}

export function activate(context: vscode.ExtensionContext): GitDiffExports {
  const git = new GitService();
  const provider = new GitShowProvider(git);
  const tracker = new ActiveDiffTracker();
  const blameHoverProvider = new BlameHoverProvider(git, tracker);
  const lineBlame = new CurrentLineBlameController(git, tracker);
  const opener = new DiffOpener(git);
  const picker = new RefPicker(git);
  const changedFiles = new ChangedFilesProvider(
    git,
    context.workspaceState,
    context.extensionUri,
  );
  const reopen: ReopenDeps = { opener, changedFiles };
  const syncHasTargetContext = (): void => {
    void vscode.commands.executeCommand(
      'setContext',
      'gitdiff.hasTarget',
      changedFiles.getCurrentTarget() !== undefined,
    );
  };
  syncHasTargetContext();
  // Drives which of the two view-mode buttons the view's title bar shows —
  // "View as List" while in tree mode and vice versa, like the SCM view.
  const syncViewModeContext = (): void => {
    void vscode.commands.executeCommand('setContext', 'gitdiff.viewMode', changedFiles.getViewMode());
  };
  syncViewModeContext();
  // Drives which of Show/Hide Line Counts the view's title bar shows.
  const syncLineCountsContext = (): void => {
    void vscode.commands.executeCommand(
      'setContext',
      'gitdiff.showLineCounts',
      changedFiles.getShowLineCounts(),
    );
  };
  syncLineCountsContext();
  context.subscriptions.push(
    changedFiles,
    changedFiles.onDidChangeTarget(syncHasTargetContext),
    changedFiles.onDidChangeViewMode(syncViewModeContext),
    vscode.commands.registerCommand('gitdiff.changedFiles.viewAsTree', () =>
      changedFiles.setViewMode('tree'),
    ),
    vscode.commands.registerCommand('gitdiff.changedFiles.viewAsList', () =>
      changedFiles.setViewMode('list'),
    ),
    changedFiles.onDidChangeShowLineCounts(syncLineCountsContext),
    vscode.commands.registerCommand('gitdiff.changedFiles.showLineCounts', () =>
      changedFiles.setShowLineCounts(true),
    ),
    vscode.commands.registerCommand('gitdiff.changedFiles.hideLineCounts', () =>
      changedFiles.setShowLineCounts(false),
    ),
    // Commit/checkout detected by the sidebar's repo watcher: blame results
    // for unchanged buffers may now differ — drop the blame caches.
    changedFiles.onDidChangeGitState(() => {
      lineBlame.handleGitStateChange();
      blameHoverProvider.handleGitStateChange();
    }),
    // Highlight the row in the Changed Files view for whatever diff is focused.
    tracker.onDidChangeActiveFile((file) => changedFiles.setActiveFile(file)),
    vscode.window.registerWebviewViewProvider(VIEW_ID, changedFiles, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );
  // Seed the highlight for a diff already focused at activation time.
  changedFiles.setActiveFile(tracker.getActiveFile());

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(GITDIFF_SCHEME, provider),
    vscode.languages.registerHoverProvider(
      [{ scheme: GITDIFF_SCHEME }, { scheme: 'file' }],
      blameHoverProvider,
    ),
    tracker,
    blameHoverProvider,
    lineBlame,
    // Open a single file's diff for one commit (its state at the commit vs its
    // parent), invoked from the `command:` link in blame hovers. Both sides are
    // read-only gitdiff: documents; a root commit diffs against the empty tree.
    vscode.commands.registerCommand(
      OPEN_COMMIT_DIFF_COMMAND,
      async (arg?: { repoRoot?: string; relPath?: string; sha?: string }) => {
        if (!arg?.repoRoot || !arg.relPath || !arg.sha) return;
        const { repoRoot, relPath, sha } = arg;
        let parent: string | undefined;
        try {
          parent = await git.parentSha(repoRoot, sha);
        } catch {
          parent = undefined;
        }
        const left = encodeGitdiffUri({ ref: parent ?? EMPTY_TREE_SHA, repoRoot, relPath });
        const right = encodeGitdiffUri({ ref: sha, repoRoot, relPath });
        const title = `${relPath.split('/').pop() ?? relPath} @ ${sha.slice(0, 8)}`;
        await vscode.commands.executeCommand('vscode.diff', left, right, title, {
          preview: true,
        });
      },
    ),
    vscode.commands.registerCommand('gitdiff.compareWithBranch', (uri?: vscode.Uri) =>
      runCompare('branch', uri, picker, opener, changedFiles),
    ),
    vscode.commands.registerCommand('gitdiff.compareWithCommit', (uri?: vscode.Uri) =>
      runCompare('commit', uri, picker, opener, changedFiles),
    ),
    vscode.commands.registerCommand('gitdiff.refresh', async () => {
      const active = tracker.getActiveGitdiffPair();
      if (!active) {
        void vscode.window.showInformationMessage('No active GitDiff diff to refresh.');
        return;
      }
      // The active tab itself: the same diff may be open in another group too.
      const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
      await refreshOrCloseUnsupported(git, provider, active.left, tab, reopen);
    }),
    vscode.commands.registerCommand('gitdiff.changeTarget', async () => {
      const active = tracker.getActiveGitdiffPair();
      if (!active) {
        void vscode.window.showInformationMessage('No active GitDiff diff.');
        return;
      }
      await runCompareForUri(currentFileUri(active), 'pick', picker, opener, changedFiles);
    }),
    // Refresh all open gitdiff: tabs when our config changes, since that may
    // alter what `git` resolves to (e.g., gitdiff.gitPath).
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (!e.affectsConfiguration('gitdiff')) return;
      await Promise.all(
        [...openGitdiffTabs()].map(({ uri, tab }) =>
          refreshOrCloseUnsupported(git, provider, uri, tab, reopen),
        ),
      );
      changedFiles.refresh();
    }),

    vscode.commands.registerCommand('gitdiff.openSettings', () =>
      vscode.commands.executeCommand(
        'workbench.action.openSettings',
        `@ext:${context.extension.id}`,
      ),
    ),
    vscode.commands.registerCommand('gitdiff.changedFiles.refresh', () => {
      void changedFiles.refresh();
    }),
    vscode.commands.registerCommand('gitdiff.changedFiles.setTarget', async () => {
      const candidates = workspaceRepoCandidates();
      if (candidates.length === 0) {
        void vscode.window.showInformationMessage(
          'GitDiff: open a folder containing a git repository first.',
        );
        return;
      }
      for (const fileUri of candidates) {
        const repoRoot = await git.repoRoot(fileUri.fsPath).catch(() => undefined);
        if (repoRoot === undefined) continue;
        const picked = await picker.pickAny(fileUri);
        if (picked) await changedFiles.setTarget(picked, repoRoot);
        return;
      }
      void vscode.window.showErrorMessage('GitDiff: Not a git repository.');
    }),
    vscode.commands.registerCommand(
      'gitdiff.changedFiles.openFile',
      async (file: ChangedFile) => {
        const target = changedFiles.getCurrentTarget();
        const repoRoot = changedFiles.getCurrentRepoRoot();
        if (!target || !repoRoot) return;
        if (await isBehindSymlink(repoRoot, file.relPath)) {
          void vscode.window.showWarningMessage(
            `GitDiff: ${file.relPath} was deleted, and its folder is now a symbolic link — diff not supported.`,
          );
          return;
        }
        await opener.open(vscode.Uri.file(file.absPath), target, file.origPath ?? null);
      },
    ),
    // On by default; `gitdiff.openAllChanges.enabled` can hide it. The `when`
    // clauses in package.json read that setting directly, so no context key is
    // needed.
    vscode.commands.registerCommand('gitdiff.changedFiles.openAll', async () => {
      // A hidden view skips auto-refresh, so its list may be old. Bring it up
      // to date before reading the target, so the list and the ref come from
      // the same refresh.
      if (!changedFiles.isViewVisible()) {
        await changedFiles.refresh({ quiet: true });
      }
      const target = changedFiles.getCurrentTarget();
      const repoRoot = changedFiles.getCurrentRepoRoot();
      if (!target || !repoRoot) {
        void vscode.window.showInformationMessage('GitDiff: set a comparison target first.');
        return;
      }
      const { files, error } = await changedFiles.getVisibleFiles();
      if (files.length === 0) {
        void vscode.window.showInformationMessage(`GitDiff: ${error ?? 'no changed files to show.'}`);
        return;
      }
      const entries = planAllChanges(files, target, repoRoot);
      const multiDiff = multiDiffAvailable(
        vscode.version,
        vscode.workspace.getConfiguration('multiDiffEditor').get<boolean>('experimental.enabled'),
      );
      if (!multiDiff) {
        // VS Code < 1.87 without the experimental multi-file diff editor:
        // fall back to one ordinary diff tab per file via the single-file
        // opener — the same path a sidebar click takes, including for deleted
        // files (absent right side), so the tabs are tracked like any other.
        for (const entry of entries) {
          await opener.open(vscode.Uri.file(entry.absPath), target, entry.left?.relPath ?? null);
        }
        return;
      }
      // Same guard as the single-file opener: binary / non-UTF-8 blobs at the
      // target get a placeholder from the content provider, which would make
      // for a misleading diff, so leave them out and say so.
      const supported = await dropUnsupported(git, entries);
      const skipped = entries.length - supported.length;
      if (skipped > 0) {
        void vscode.window.showWarningMessage(
          `GitDiff: skipped ${skipped} file${skipped === 1 ? '' : 's'} that cannot be compared with ${target.display} (binary, not UTF-8, symbolic link or folder).`,
        );
      }
      if (supported.length === 0) return;
      const toWorkspace = await workspaceUriMapper(repoRoot);
      const shownUri = (abs: string): vscode.Uri => toWorkspace(abs) ?? vscode.Uri.file(abs);
      const resources = supported.map((entry) => {
        const right = shownUri(entry.absPath);
        return [
          right,
          entry.left
            ? encodeGitdiffUri({
                ...entry.left,
                displayPath: shownUri(path.join(repoRoot, entry.left.relPath)).path,
              })
            : undefined,
          entry.hasRight ? right : undefined,
        ];
      });
      await vscode.commands.executeCommand(
        'vscode.changes',
        `${ALL_CHANGES_TITLE_PREFIX}${target.display})`,
        resources,
      );
    }),
    vscode.commands.registerCommand(
      'gitdiff.changedFiles.revertFile',
      async (arg?: ChangedFile) => {
        // The webview always passes a ChangedFile, but the command is also
        // reachable from the Command Palette / a keybinding with no argument —
        // no-op rather than throwing on `file.relPath`.
        if (!arg || typeof arg.relPath !== 'string') {
          void vscode.window.showInformationMessage(
            'GitDiff: use the ↺ button on a file in the Changed Files view to revert it.',
          );
          return;
        }
        const target = changedFiles.getCurrentTarget();
        const repoRoot = changedFiles.getCurrentRepoRoot();
        if (!target || !repoRoot) return;
        // Act on the row in the current list, never on the caller's copy: that
        // may come from another repo or target, or name a path git resolves to
        // a different file.
        const findRow = (): ChangedFile | undefined =>
          changedFiles
            .getAllFiles()
            .find((f) => f.relPath === arg.relPath && f.absPath === arg.absPath);
        const file = findRow();
        if (!file) {
          void vscode.window.showWarningMessage(
            `GitDiff: ${arg.relPath} is not in the Changed Files list. Refresh the view and try again.`,
          );
          return;
        }
        // For a rename, pass the old path so the revert also restores the
        // original name. Only for `R` — a copy's source is an unrelated file
        // that may carry edits the user didn't ask to discard.
        const renameFrom = file.status === 'R' ? file.origPath : undefined;
        const failed = (err: unknown): void => {
          void vscode.window.showErrorMessage(
            `GitDiff: failed to revert ${file.relPath}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        };
        let plan: RevertPlan;
        try {
          plan = await git.planRevert(repoRoot, target.ref, file.relPath, renameFrom);
        } catch (err) {
          failed(err);
          return;
        }
        const choice = await vscode.window.showWarningMessage(
          revertPrompt(file, target, plan),
          { modal: true },
          'Revert',
        );
        if (choice !== 'Revert') return;
        const now = findRow();
        if (
          changedFiles.getCurrentTarget()?.ref !== target.ref ||
          changedFiles.getCurrentRepoRoot() !== repoRoot ||
          now?.status !== file.status ||
          now.origPath !== file.origPath
        ) {
          void vscode.window.showWarningMessage(
            `GitDiff: ${file.relPath} was not reverted, because the Changed Files list changed in the meantime.`,
          );
          return;
        }
        try {
          // Revert to the pinned `target.ref` deliberately — NOT a re-resolved
          // branch tip. The sidebar's file list and every diff it opens are
          // computed against this exact SHA (ChangedFilesProvider holds it for
          // the target's lifetime), so reverting to it keeps the result
          // consistent with the diff the user is looking at. Re-resolving a
          // branch that advanced since selection would restore content that
          // doesn't match the displayed comparison.
          await git.revertFileToRef(
            repoRoot,
            target.ref,
            file.relPath,
            renameFrom,
            plan.fingerprint,
          );
        } catch (err) {
          failed(err);
          return;
        }
        await changedFiles.refresh();
      },
    ),
    vscode.commands.registerCommand('gitdiff.changedFiles.clearTarget', async () => {
      const tabs: vscode.Tab[] = [];
      for (const { tab } of openGitdiffTabs()) tabs.push(tab);
      tabs.push(...openGitdiffMultiDiffTabs());
      await changedFiles.clearTarget();
      if (tabs.length > 0) {
        await vscode.window.tabGroups.close(tabs);
      }
    }),
  );

  // Restore-sweep: any gitdiff: tabs that VSCode reopened before we activated
  // need a re-render now that the provider is registered. If the blob has
  // changed kind to binary/non-UTF-8 since the diff was first opened, close
  // it rather than show misleading content.
  void Promise.all(
    [...openGitdiffTabs()].map(({ uri, tab }) =>
      refreshOrCloseUnsupported(git, provider, uri, tab).catch(() => {}),
    ),
  );

  return { changedFiles, lineBlame };
}

export async function deactivate(): Promise<void> {
  const toClose: vscode.Tab[] = [];
  for (const { tab } of openGitdiffTabs()) toClose.push(tab);
  toClose.push(...openGitdiffMultiDiffTabs());
  if (toClose.length > 0) {
    await vscode.window.tabGroups.close(toClose);
  }
}

/** Say exactly what a revert discards, and which commit it goes back to. */
function revertPrompt(file: ChangedFile, target: PickedRef, plan: RevertPlan): string {
  const to = target.ref.startsWith(target.display)
    ? target.display
    : `${target.display} (${target.ref.slice(0, 8)})`;
  if (file.status === 'R' && file.origPath) {
    return `Revert the rename of "${file.origPath}" to "${file.relPath}"? This restores "${file.origPath}" from ${to} and deletes "${file.relPath}", with all its staged and unstaged changes.`;
  }
  if (file.status === 'A' || file.status === 'C' || file.status === '?') {
    return `Revert "${file.relPath}" to ${to}? The file does not exist there, so this deletes it, with all its staged and unstaged changes.`;
  }
  // Whether it is really gone: an ignored copy may have taken its place.
  if (file.status === 'D' && !plan.onDisk) {
    return `Revert "${file.relPath}" to ${to}? This brings the deleted file back${
      plan.stagedDraft ? ', and discards the changes to it that you staged' : ''
    }.`;
  }
  return `Revert "${file.relPath}" to ${to}? This discards all your staged and unstaged changes to this file.`;
}

type Mode = 'branch' | 'commit' | 'pick';

async function runCompare(
  mode: Mode,
  uri: vscode.Uri | undefined,
  picker: RefPicker,
  opener: DiffOpener,
  changedFiles: ChangedFilesProvider,
): Promise<void> {
  const target = uri ?? activeFileUri();
  if (!target) {
    void vscode.window.showInformationMessage('Open a file from your workspace first.');
    return;
  }
  await runCompareForUri(target, mode, picker, opener, changedFiles);
}

/**
 * The file that a command without an argument is about. The active text editor
 * is not enough: it is the read-only `gitdiff:` document when the left side of
 * a diff has the focus, and a notebook or custom editor has none for the file.
 */
function activeFileUri(): vscode.Uri | undefined {
  const editor = vscode.window.activeTextEditor?.document.uri;
  if (editor?.scheme === 'file') return editor;
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputTextDiff || input instanceof vscode.TabInputNotebookDiff) {
    return currentFileUri({ left: input.original, right: input.modified });
  }
  if (
    input instanceof vscode.TabInputText ||
    input instanceof vscode.TabInputNotebook ||
    input instanceof vscode.TabInputCustom
  ) {
    return input.uri;
  }
  return editor;
}

async function runCompareForUri(
  fileUri: vscode.Uri,
  mode: Mode,
  picker: RefPicker,
  opener: DiffOpener,
  changedFiles: ChangedFilesProvider,
): Promise<void> {
  if (fileUri.scheme !== 'file') {
    void vscode.window.showInformationMessage('Open a file from your workspace first.');
    return;
  }
  const picked = await pickRef(mode, picker, fileUri);
  if (!picked) return;
  const repoRoot = await opener.open(fileUri, picked);
  if (repoRoot) {
    // Populate the sidebar without blocking the compare command — the diff
    // tab is already open; the changed-files scan can finish in the
    // background and update the sidebar when ready.
    void changedFiles.setTarget(picked, repoRoot);
  }
}

function pickRef(mode: Mode, picker: RefPicker, fileUri: vscode.Uri) {
  switch (mode) {
    case 'commit':
      return picker.pickCommit(fileUri);
    case 'branch':
      return picker.pickBranch(fileUri);
    case 'pick':
      return picker.pickAny(fileUri);
  }
}

/**
 * A path to resolve the repo from when the user didn't name a file (the
 * sidebar's Set Target). The active editor is preferred — it's what the user
 * is looking at — but only when it lives inside an open workspace folder.
 * A window opened on a linked worktree routinely has files from the *parent*
 * repo open (worktrees are commonly created under it, e.g.
 * `<repo>/.claude/worktrees/<name>`), and resolving from such a file pins the
 * sidebar to the parent repo — silently listing that repo's changes instead
 * of the worktree's. Falling back to the workspace folder keeps the sidebar
 * on the repo the window is actually open on.
 *
 * Exported for unit tests only.
 */
export function pickAnyWorkspaceFileUri(): vscode.Uri | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  const folderUri = folder?.uri.scheme === 'file' ? folder.uri : undefined;
  const active = activeFileUri();
  if (active && active.scheme === 'file') {
    // No workspace folder to fall back to (a loose file window): the active
    // file is the only thing we can resolve from.
    if (!folderUri || vscode.workspace.getWorkspaceFolder(active)) return active;
  }
  return folderUri;
}

/**
 * Paths to look for a repo at, best first: in a multi-root window the first
 * folder need not be a git repository.
 */
function workspaceRepoCandidates(): vscode.Uri[] {
  const first = pickAnyWorkspaceFileUri();
  const folders = (vscode.workspace.workspaceFolders ?? [])
    .map((f) => f.uri)
    .filter((u) => u.scheme === 'file');
  return first ? [first, ...folders] : folders;
}

/**
 * The working-tree file a diff is about. For a deleted file the right side is
 * an empty `gitdiff:` document, so rebuild the path from the left.
 */
function workingFileUri(pair: { left: vscode.Uri; right: vscode.Uri }): vscode.Uri {
  if (pair.right.scheme !== GITDIFF_SCHEME) return pair.right;
  try {
    if (decodeGitdiffUri(pair.right).ref !== EMPTY_TREE_SHA) return pair.right;
    const { repoRoot, relPath, workingPath } = decodeGitdiffUri(pair.left);
    return vscode.Uri.file(path.join(repoRoot, workingPath ?? relPath));
  } catch {
    return pair.right;
  }
}

/** As `workingFileUri`, but a commit's own diff gives the file as it is now. */
function currentFileUri(pair: { left: vscode.Uri; right: vscode.Uri }): vscode.Uri {
  const uri = workingFileUri(pair);
  if (uri.scheme !== GITDIFF_SCHEME) return uri;
  try {
    const { repoRoot, relPath } = decodeGitdiffUri(uri);
    return vscode.Uri.file(path.join(repoRoot, relPath));
  } catch {
    return uri;
  }
}

/** Whether the file was deleted, or recreated, since the diff was opened. */
async function workingSideChanged(right: vscode.Uri, fileUri: vscode.Uri): Promise<boolean> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === right.toString());
  if (open?.isDirty) return false;
  const onDisk = await fs.promises.lstat(fileUri.fsPath).then(
    () => true,
    () => false,
  );
  return onDisk !== (right.scheme === 'file');
}

/** Whether the diff should now show the file at the target under another name. */
async function originalPathChanged(
  git: GitService,
  { ref, repoRoot, relPath, workingPath = relPath }: ReturnType<typeof decodeGitdiffUri>,
): Promise<boolean> {
  if (ref === EMPTY_TREE_SHA) return false;
  try {
    if (await git.pathExistsAtRef(repoRoot, ref, workingPath)) return workingPath !== relPath;
    const rows = await git.listChangedPaths(repoRoot, ref);
    const row = rows.find((r) => r.relPath === workingPath);
    return (row?.origPath ?? workingPath) !== relPath;
  } catch {
    return false;
  }
}

function* openGitdiffTabs(): Generator<{ uri: vscode.Uri; tab: vscode.Tab }> {
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      if (input instanceof vscode.TabInputTextDiff && input.original.scheme === GITDIFF_SCHEME) {
        yield { uri: input.original, tab };
      }
    }
  }
}

/** Title prefix of the multi-file "All changes" tab; also used to recognise it. */
const ALL_CHANGES_TITLE_PREFIX = 'All changes (vs ';

/**
 * "All changes" tabs opened via `vscode.changes`. Their input is a
 * `TabInputTextMultiDiff`, which the 1.85 typings don't declare yet, so
 * detect it structurally. `textDiffs` lists only two-sided entries, so a tab
 * holding nothing but additions/deletions is recognised by our title instead.
 * Kept separate from `openGitdiffTabs()` because the per-URI refresh /
 * re-open logic there assumes a single-file diff tab.
 */
function openGitdiffMultiDiffTabs(): vscode.Tab[] {
  const tabs: vscode.Tab[] = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const textDiffs = (tab.input as { textDiffs?: unknown } | undefined)?.textDiffs;
      if (!Array.isArray(textDiffs)) continue;
      const isOurs =
        tab.label.startsWith(ALL_CHANGES_TITLE_PREFIX) ||
        textDiffs.some((d: { original?: vscode.Uri }) => d?.original?.scheme === GITDIFF_SCHEME);
      if (isOurs) tabs.push(tab);
    }
  }
  return tabs;
}

/** Max parallel `git show` probes when preflighting the multi-file diff. */
const PREFLIGHT_CONCURRENCY = 8;

/**
 * Drop entries the diff editor can't compare (order kept): a target-side blob
 * that is binary or not UTF-8, or a working side that is a symbolic link (the
 * editor would open the file it points to) or a folder.
 */
async function dropUnsupported(
  git: GitService,
  entries: readonly ChangeEntry[],
): Promise<ChangeEntry[]> {
  const keep: boolean[] = entries.map(() => true);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < entries.length) {
      const i = next++;
      const { left, hasRight, absPath } = entries[i];
      if (hasRight) {
        const st = await fs.promises.lstat(absPath).catch(() => undefined);
        if (st?.isSymbolicLink() || st?.isDirectory()) {
          keep[i] = false;
          continue;
        }
      }
      if (!left) continue;
      try {
        const show = await git.showFileAtSha(left.repoRoot, left.ref, left.relPath);
        if (show.exists && show.kind !== 'text') keep[i] = false;
      } catch {
        // Let the content provider surface the error in the diff itself.
      }
    }
  }
  await Promise.all(Array.from({ length: PREFLIGHT_CONCURRENCY }, worker));
  return entries.filter((_, i) => keep[i]);
}

interface ReopenDeps {
  opener: DiffOpener;
  changedFiles: ChangedFilesProvider;
}

/**
 * Refresh policy:
 *  - If the URI carries a `branch`, re-resolve it to the current tip SHA.
 *    If the SHA changed, close the old diff and open a new one against the
 *    new tip. (Keeps "Compare with Branch main" tracking main as it advances.)
 *    The sidebar follows if it is on the same branch: Revert goes to the
 *    sidebar's commit, which must be the one the diff shows.
 *  - If the resolved blob is binary/non-UTF-8, close with a warning rather
 *    than show misleading placeholder content.
 *  - Otherwise, fire onDidChange for the existing URI.
 */
async function refreshOrCloseUnsupported(
  git: GitService,
  provider: GitShowProvider,
  uri: vscode.Uri,
  tab: vscode.Tab | undefined,
  reopen?: ReopenDeps,
): Promise<void> {
  let parts: ReturnType<typeof decodeGitdiffUri>;
  try {
    parts = decodeGitdiffUri(uri);
  } catch {
    return;
  }

  const sidebarBefore = reopen?.changedFiles.getCurrentTarget();
  let effectiveSha = parts.ref;
  let branchAdvanced = false;
  if (parts.branch) {
    try {
      // Undefined when the branch was deleted or renamed: leave the SHA pinned.
      const newSha = await git.branchTip(parts.repoRoot, parts.branch);
      if (newSha !== undefined && newSha !== parts.ref) {
        effectiveSha = newSha;
        branchAdvanced = true;
      }
    } catch {
      // git failed; leave the SHA pinned.
    }
  }

  // Re-open rather than re-render when the diff itself is out of date: the
  // branch has moved, the working file has been deleted or has come back, or git
  // now gives the file another old name, or none.
  // Not for a commit's own diff, whose modified side is no working-tree file.
  const input = tab?.input;
  if (tab && reopen && input instanceof vscode.TabInputTextDiff) {
    const fileUri = workingFileUri({ left: uri, right: input.modified });
    if (
      fileUri.scheme === 'file' &&
      (branchAdvanced ||
        (await workingSideChanged(input.modified, fileUri)) ||
        (await originalPathChanged(git, parts)))
    ) {
      const picked = {
        ref: effectiveSha,
        display: parts.branch ?? parts.ref.slice(0, 8),
        ...(parts.branch ? { branch: parts.branch } : {}),
      };
      await vscode.window.tabGroups.close(tab);
      // Let the opener work out the old name again: the one in the URI belongs
      // to the commit the diff was opened against.
      const opened = await reopen.opener.open(fileUri, picked);
      const { changedFiles } = reopen;
      const sidebarRoot = changedFiles.getCurrentRepoRoot();
      if (
        opened !== undefined &&
        branchAdvanced &&
        sidebarBefore?.branch === parts.branch &&
        // Unless the sidebar has moved meanwhile, perhaps past this commit.
        changedFiles.getCurrentTarget()?.ref === sidebarBefore?.ref &&
        changedFiles.getCurrentTarget()?.branch === sidebarBefore?.branch &&
        sidebarBefore?.ref !== effectiveSha &&
        sidebarRoot !== undefined &&
        samePath(sidebarRoot, parts.repoRoot)
      ) {
        await changedFiles.setTarget(picked, parts.repoRoot);
      }
      return;
    }
  }

  let kind: 'text' | 'binary' | 'nonUtf8' = 'text';
  let exists = true;
  try {
    const show = await git.showFileAtSha(parts.repoRoot, effectiveSha, parts.relPath);
    kind = show.kind;
    exists = show.exists;
  } catch {
    // ignore — fall through and let the provider surface the error.
  }
  if (kind === 'binary' || kind === 'nonUtf8') {
    void vscode.window.showWarningMessage(
      `GitDiff: ${parts.relPath} at ${effectiveSha.slice(0, 8)} is now ${
        kind === 'binary' ? 'binary' : 'not valid UTF-8'
      } — closing diff.`,
    );
    if (tab) {
      await vscode.window.tabGroups.close(tab);
    }
    return;
  }

  void exists; // currently unused; kept for future title updates.
  provider.refresh(uri);
}
