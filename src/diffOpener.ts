import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { EMPTY_TREE_SHA, GitService } from './gitService';
import { encodeGitdiffUri } from './util/uri';
import { workspaceUriMapper } from './util/workspacePath';
import type { PickedRef } from './refPicker';

export class DiffOpener {
  constructor(private readonly git: GitService) {}

  /**
   * Open a diff comparing `fileUri` (working-tree, editable) against `picked`.
   * The picker has already resolved the ref to a full SHA. If `picked.branch`
   * is set, the URI carries the branch name so refresh can re-resolve to the
   * branch's current tip.
   *
   * Returns the resolved `repoRoot` on success so the caller can wire other
   * UI (e.g. the changed-files sidebar) to the same repo + target. Returns
   * `undefined` if the diff was not opened (not-a-repo, binary, non-UTF-8,
   * folder, symbolic link, git failure); the user has then been told why.
   *
   * `renamedFrom` is the file's old name at `picked`, or `null` if the caller
   * knows that it was not renamed; when omitted, git is asked. It is used only
   * when the target does not have the file under its current name, so the diff
   * compares old content with the renamed working-tree file rather than showing
   * it as an addition.
   */
  async open(
    fileUri: vscode.Uri,
    picked: PickedRef,
    renamedFrom?: string | null,
  ): Promise<string | undefined> {
    let repoRoot: string;
    try {
      repoRoot = await this.git.repoRoot(fileUri.fsPath);
    } catch {
      void vscode.window.showErrorMessage('GitDiff: Not a git repository.');
      return undefined;
    }
    try {
      return (await this.openInRepo(repoRoot, fileUri, picked, renamedFrom)) ? repoRoot : undefined;
    } catch (err) {
      void vscode.window.showErrorMessage(
        `GitDiff: failed to open the diff for ${path.basename(fileUri.fsPath)}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return undefined;
    }
  }

  private async openInRepo(
    repoRoot: string,
    fileUri: vscode.Uri,
    picked: PickedRef,
    renamedFrom: string | null | undefined,
  ): Promise<boolean> {
    const fileName = path.basename(fileUri.fsPath);
    const onDisk = await lstatOrUndefined(fileUri.fsPath);
    if (onDisk?.isDirectory()) {
      void vscode.window.showWarningMessage(
        `GitDiff: ${fileName} is a folder or a nested repository — diff not supported.`,
      );
      return false;
    }
    if (onDisk?.isSymbolicLink()) {
      // Git stores the link's target path, while the editor would open (and
      // edit) the file it points to: the two sides are not comparable.
      void vscode.window.showWarningMessage(
        `GitDiff: ${fileName} is a symbolic link — open the file it points to instead.`,
      );
      return false;
    }

    const workingPath = this.git.relPath(repoRoot, fileUri.fsPath);
    const sha = picked.ref;
    let relPath = workingPath;
    let show = await this.git.showFileAtSha(repoRoot, sha, relPath);
    if (!show.exists) {
      const oldPath = await this.oldPathAt(repoRoot, sha, workingPath, renamedFrom);
      if (oldPath !== undefined) {
        relPath = oldPath;
        show = await this.git.showFileAtSha(repoRoot, sha, relPath);
      }
    }
    if (show.exists && show.kind === 'binary') {
      void vscode.window.showWarningMessage(
        `GitDiff: ${fileName} at ${picked.display} is binary — diff not supported in v1.`,
      );
      return false;
    }
    if (show.exists && show.kind === 'nonUtf8') {
      void vscode.window.showWarningMessage(
        `GitDiff: ${fileName} at ${picked.display} is not valid UTF-8 — only UTF-8 text is supported in v1.`,
      );
      return false;
    }

    // Remap only a path the workspace does not already show (the sidebar's,
    // built from the physical root). A URI under a workspace folder is the one
    // Explorer uses; rebuilding it would resolve directory symlinks inside the
    // repo and open the same file under a second URI.
    const toWorkspace = await workspaceUriMapper(repoRoot);
    const shown = vscode.workspace.getWorkspaceFolder(fileUri)
      ? fileUri
      : toWorkspace(fileUri.fsPath) ?? fileUri;
    // Show the left side under the same folder, by its name at the target.
    let displayPath: string | undefined;
    if (shown.toString() !== vscode.Uri.file(path.join(repoRoot, workingPath)).toString()) {
      displayPath =
        relPath === workingPath
          ? shown.path
          : (toWorkspace(path.join(repoRoot, relPath)) ?? shown).path;
    }
    const left = encodeGitdiffUri({
      ref: sha,
      repoRoot,
      relPath,
      ...(relPath !== workingPath ? { workingPath } : {}),
      ...(displayPath !== undefined ? { displayPath } : {}),
      ...(picked.branch ? { branch: picked.branch } : {}),
    });

    // A deleted file has no working side to edit: show an empty read-only one.
    // Unsaved edits in an open editor still count as a working side.
    const isDeleted =
      !onDisk &&
      !vscode.workspace.textDocuments.some(
        (d) => d.isDirty && d.uri.toString() === shown.toString(),
      );
    if (isDeleted && !show.exists) {
      void vscode.window.showInformationMessage(
        `GitDiff: ${fileName} exists neither in the working tree nor at ${picked.display}.`,
      );
      return false;
    }
    const right = isDeleted
      ? encodeGitdiffUri({
          ref: EMPTY_TREE_SHA,
          repoRoot,
          relPath: workingPath,
          ...(displayPath !== undefined ? { displayPath: shown.path } : {}),
        })
      : shown;
    const relation = isDeleted ? 'deleted vs' : show.exists ? 'vs' : 'new vs';
    await vscode.commands.executeCommand(
      'vscode.diff',
      left,
      right,
      `${fileName} (${relation} ${picked.display})`,
      { preview: false },
    );
    return true;
  }

  /** The name a file missing at `sha` had there, if it has been renamed since. */
  private async oldPathAt(
    repoRoot: string,
    sha: string,
    workingPath: string,
    renamedFrom: string | null | undefined,
  ): Promise<string | undefined> {
    if (renamedFrom !== undefined) return renamedFrom ?? undefined;
    const rows = await this.git.listChangedPaths(repoRoot, sha);
    return rows.find((r) => r.relPath === workingPath)?.origPath;
  }
}

async function lstatOrUndefined(p: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw err;
  }
}
