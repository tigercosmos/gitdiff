import * as path from 'path';
import * as vscode from 'vscode';
import { workspaceAlias } from './changedFilesProvider';
import { GitService } from './gitService';
import { encodeGitdiffUri } from './util/uri';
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
   * `undefined` if the diff was not opened (not-a-repo, binary, non-UTF-8).
   *
   * `relPathAtTarget` overrides the path read at the target — for a renamed
   * file, the pre-rename path — so the diff compares old content with the
   * renamed working-tree file rather than showing it as an addition.
   */
  async open(
    fileUri: vscode.Uri,
    picked: PickedRef,
    relPathAtTarget?: string,
  ): Promise<string | undefined> {
    let repoRoot: string;
    try {
      repoRoot = await this.git.repoRoot(fileUri.fsPath);
    } catch {
      void vscode.window.showErrorMessage('GitDiff: Not a git repository.');
      return undefined;
    }
    const workingPath = this.git.relPath(repoRoot, fileUri.fsPath);
    const relPath = relPathAtTarget ?? workingPath;
    const sha = picked.ref;

    const show = await this.git.showFileAtSha(repoRoot, sha, relPath);
    if (show.exists && show.kind === 'binary') {
      void vscode.window.showWarningMessage(
        `GitDiff: ${path.basename(fileUri.fsPath)} at ${picked.display} is binary — diff not supported in v1.`,
      );
      return undefined;
    }
    if (show.exists && show.kind === 'nonUtf8') {
      void vscode.window.showWarningMessage(
        `GitDiff: ${path.basename(fileUri.fsPath)} at ${picked.display} is not valid UTF-8 — only UTF-8 text is supported in v1.`,
      );
      return undefined;
    }
    const alias = workspaceAlias(repoRoot, fileUri);
    // Remap only paths from outside the workspace (the sidebar's, built from the
    // physical root). A URI already under a workspace folder is the one Explorer
    // uses; rebuilding it would resolve directory symlinks inside the repo and
    // open the same file under a second URI.
    const right =
      alias && !vscode.workspace.getWorkspaceFolder(fileUri)
        ? vscode.Uri.file(path.join(alias, workingPath))
        : fileUri;
    // Same path on both sides, unless the file had another name at the target.
    const displayPath =
      alias && relPath !== workingPath
        ? vscode.Uri.file(path.join(alias, relPath)).path
        : right.path;
    const left = encodeGitdiffUri({
      ref: sha,
      repoRoot,
      relPath,
      ...(alias ? { displayPath } : {}),
      ...(picked.branch ? { branch: picked.branch } : {}),
    });
    const fileName = path.basename(fileUri.fsPath);
    const title = show.exists
      ? `${fileName} (vs ${picked.display})`
      : `${fileName} (new vs ${picked.display})`;
    await vscode.commands.executeCommand('vscode.diff', left, right, title, {
      preview: false,
    });
    return repoRoot;
  }
}
