<p align="center">
  <table align="center"><tr><td bgcolor="#ffffff" align="center" style="background-color:#ffffff;padding:12px;border-radius:12px;">
    <img alt="GitDiff logo" src="icons/activity.png" width="96">
  </td></tr></table>
</p>

<h1 align="center">GitDiff — Git Diff Against Any Branch or Commit</h1>

<p align="center">
  <strong>Git diff your working tree against any branch or commit — and keep editing.</strong>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=tigercosmos.gitdiff"><img alt="VS Code Marketplace" src="https://img.shields.io/badge/VS%20Code-Marketplace-007ACC?logo=visualstudiocode&logoColor=white"></a>
  <img alt="VS Code engine" src="https://img.shields.io/badge/VS%20Code-%5E1.85-1f6feb">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.4-3178c6?logo=typescript&logoColor=white">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-green">
</p>

<p align="center">
  <img alt="GitDiff demo" src="demo/demo.gif">
</p>

---

## Why GitDiff?

VS Code's built-in Git diff compares against **HEAD** or the **index**. It does not let you ask:

> *"How does this file in my working tree look compared to `origin/main`? Or to that commit from last Tuesday?"*

GitDiff does exactly that — and unlike a read-only `git diff`, **the working-tree side stays live and editable**. You can read the comparison and fix the code in the same view, then hit save.

## Features

- **Compare against any branch** — local or remote-tracking, with a quick-pick search.
- **Compare against any commit** — recent commits in a picker, plus a free-form "Enter SHA…" option.
- **Latest commits, one click away** — the target chooser lists the 3 newest commits on the current branch (short SHA, subject, author, age) right below the **Branch…** / **Commit…** rows, so "diff against my last commit" no longer means walking into a submenu.
- **Type a target directly** — in the target chooser ("Change Target…" / "Set Comparison Target…"), skip the Branch/Commit submenus and just type any revision — a branch, tag, SHA, or expression like `HEAD~2` — and pick **Compare with '…'**. Branch names keep tip-tracking semantics; everything else is pinned to the resolved commit.
- **Editable right pane** — it's the real file on disk. Edit and save like any normal editor.
- **Read-only left pane** — backed by `git show <ref>:<path>`, so you can't accidentally clobber history.
- **Current-line blame** — the line your cursor is on shows a dim end-of-line annotation (author, date, commit subject) in any file in a git repo and in GitDiff's diff panes. Toggle with `gitdiff.lineBlame.enabled`.
- **Blame on hover** — hover a line to see the last commit that touched it (author, date, commit subject, short SHA), plus a link to **open that commit's diff for the file** in the editor and, when a remote is configured, links to **view the commit on the web** and its **pull/merge request** (resolved from the commit subject — no token or API call). The working-tree side blames your live contents, so it stays accurate as you edit; uncommitted lines show a clean "Not committed yet".
- **Changed-Files sidebar** — pick a target once, see every file in your tree that differs from it, click to open the diff. The list refreshes itself when you save a file or when the repo changes underneath you (commit, checkout, staging — from any terminal or the built-in SCM view).
- **All changes in one scroll** — click **Open All Changes** in the view's title to open every listed file in a single multi-file diff tab and review top to bottom, like a pull request page. It follows the sidebar's search and path filters, and the working-tree side stays editable. Needs the VS Code multi-file diff editor (on by default since 1.87); older versions open one diff tab per file instead.
- **Tree or list layout** — by default the sidebar nests changed files under their folders the way the Explorer does (folders first, single-child folder chains compacted into one `a/b/c` row, click or ←/→ to collapse/expand), so you can see at a glance which parts of the codebase a change touches. Switch to a flat list and back with the **View as List** / **View as Tree** button in the view's title; the choice is remembered per workspace.
- **Line counts** — the sidebar shows how many lines changed. The line under the target bar shows the total, e.g. `6 files +1,767 −18`. Every file row shows its own `+added −deleted`, and every folder row shows the sum of all files below it, even when collapsed. Untracked files count all their lines as added; binary files show `binary`. The total follows the search and path filters. Hide or show the counts with the **Hide Line Counts** / **Show Line Counts** button in the view's title; the choice is remembered per workspace.
- **Active-file highlight** — the file shown in the focused diff is highlighted in the sidebar list (and scrolled into view), so you always know where you are while clicking through changes.
- **Revert a file to the target** — hover a row in the sidebar and click the **↺** button (aligned right) to discard that file's working-tree changes and restore it to its state at the comparison branch/commit. Working-tree additions are removed; files deleted from your tree are recreated. A confirmation prompt guards the discard.
- **Search + path filters in the sidebar** — narrow the changed-files list with a content search (match case / whole word / regex toggles, mirroring VS Code Search) plus comma-separated `files to include` / `files to exclude` glob inputs that work like the ones in VS Code Search.
- **Live branch tracking** — when comparing against a branch, "Refresh" re-resolves it to the current tip.
- **Repo-aware** — works correctly with multi-root workspaces, nested repos, and reserved characters in branch names.
- **Safe by default** — refuses to diff binary or non-UTF-8 blobs, declares no virtual-workspace support, and the `git` binary path is machine-scoped (workspace settings can't override it).

## Install

**From the VS Code Marketplace**

Search for **git diff** or **Git Diff**, or install directly:

```
ext install tigercosmos.gitdiff
```

**From a `.vsix`**

```bash
code --install-extension gitdiff-0.9.0.vsix
```

## Usage

### Compare a single file

1. Open any file from your workspace.
2. Run one of:
   - `GitDiff: Compare with Branch…`
   - `GitDiff: Compare with Commit…`
3. Pick a target. The diff opens with **the target on the left** (read-only) and **your working-tree file on the right** (editable).

You can also right-click a file in the Explorer or on the editor tab to launch either command.

Hover over any line in the diff to see the last commit that touched it — author, date, commit subject, and short SHA.

### Browse every changed file

1. Click the **GitDiff** icon in the Activity Bar.
2. Hit **Set Comparison Target…** in the view's title. The first row of the chooser is your **default target** (`$(star-full)`), so comparing against it is one click or Enter. The default is the remote's default branch: the one `origin/HEAD` points at, usually `origin/main` or `origin/master`. Without `origin/HEAD`, it is `origin/main`, then `origin/master`. To use another branch, set `gitdiff.defaultTarget`; the **Open Settings** button (`$(gear)`) in the view's title opens GitDiff's settings. Below it, the chooser offers **Branch…**, **Commit…**, the **3 newest commits on the current branch** as one-click rows, and free-form typing of any revision. Nothing is compared until you pick a target.
3. Click any file to open its diff against your chosen target. Files are grouped under their folders; click a folder (or press ← / →) to collapse or expand it. Prefer a flat list? Click **View as List** (`$(list-flat)`) in the view's title — **View as Tree** (`$(list-tree)`) brings the folders back. Each row shows its `+added −deleted` line counts, and the line under the target shows the total. To hide the counts, click **Hide Line Counts** (`$(eye-closed)`); **Show Line Counts** (`$(symbol-numeric)`) brings them back.
4. Narrow the list with the **Search** box (toggle match-case / whole-word / regex on the right) and the **files to include** / **files to exclude** filters. The two file filters work like the ones in VS Code Search: a comma-separated list of glob patterns, not regular expressions. A plain name matches a whole file or folder name at any depth (`src`, `README.md`). To match a part of a name, add `*`: `*auth*` finds `middleware/third_party_auth.go`. Start with `./` to match from the root of the repository only (`./src/*.ts`). More examples: `*.ts`, `*.{ts,tsx}`, `**/*.test.ts`. Letter case matters only on Linux. Filter state is remembered per workspace.
5. Hover a row and click the **↺ Revert** button on the right to discard that file's changes and restore it to the target (a confirmation prompt guards the discard).
6. Use the **Clear Comparison Target** button (`$(clear-all)`) in the view's title to drop the target and close every open GitDiff diff in one click.

### Editor title actions

When a GitDiff diff is the active editor:

| Action | Command |
|---|---|
| Refresh the diff (re-resolves branch tips) | `gitdiff.refresh` |
| Pick a different target | `gitdiff.changeTarget` |

## Commands

| Command | ID |
|---|---|
| Compare with Branch… | `gitdiff.compareWithBranch` |
| Compare with Commit… | `gitdiff.compareWithCommit` |
| Refresh Diff | `gitdiff.refresh` |
| Change Target… | `gitdiff.changeTarget` |
| Set Comparison Target… (sidebar) | `gitdiff.changedFiles.setTarget` |
| Open All Changes (sidebar) | `gitdiff.changedFiles.openAll` |
| Refresh Changed Files (sidebar) | `gitdiff.changedFiles.refresh` |
| Revert File to Comparison Target (sidebar) | `gitdiff.changedFiles.revertFile` |
| Clear Comparison Target (sidebar) | `gitdiff.changedFiles.clearTarget` |
| View Changed Files as Tree (sidebar) | `gitdiff.changedFiles.viewAsTree` |
| View Changed Files as List (sidebar) | `gitdiff.changedFiles.viewAsList` |
| Show Line Counts (sidebar) | `gitdiff.changedFiles.showLineCounts` |
| Hide Line Counts (sidebar) | `gitdiff.changedFiles.hideLineCounts` |
| Open Settings (sidebar) | `gitdiff.openSettings` |

## Configuration

| Setting | Type | Default | Description |
|---|---|---|---|
| `gitdiff.defaultTarget` | string | `""` | Default branch to compare against, shown as the first row of the target chooser (**Set Comparison Target…** and **Change Target…**). Empty uses the branch `origin/HEAD` points at (usually `origin/main` or `origin/master`); without `origin/HEAD`, `origin/main`, then `origin/master`. Any branch, tag, or commit works. If the name does not resolve, the chooser says so and links to Settings. |
| `gitdiff.commitPickerLimit` | number | `100` | Maximum number of recent commits shown in the commit picker (1–5000). |
| `gitdiff.openAllChanges.enabled` | boolean | `true` | Show the **Open All Changes** button in the Changed Files view — one multi-file diff tab for every listed file (per-file tabs on VS Code < 1.87). Set to `false` to hide the button. |
| `gitdiff.gitPath` | string | `""` | Absolute path to the `git` executable. Empty resolves from `PATH`. **Machine-scoped** — workspace settings cannot override it. |

## Requirements

- VS Code **1.85** or newer. The optional multi-file **Open All Changes** view uses the multi-file diff editor, which VS Code turns on by default from **1.87**; on 1.85–1.86 it opens one diff tab per file instead unless `multiDiffEditor.experimental.enabled` is set.
- A local `git` binary on `PATH` (or set `gitdiff.gitPath`).
- A real `file:` workspace. Virtual workspaces (`vscode.dev`, browser-based Codespaces, Remote – Repositories) are not supported.

## How it works

```
┌──────────────────────────────────────────────────────────────┐
│  extension.ts        — activation, command + provider wiring │
├──────────────────────────────────────────────────────────────┤
│  GitService          — shells out to `git` via execFile      │
│  RefPicker           — QuickPick UI for branches and commits │
│  DiffOpener          — builds URIs and calls vscode.diff     │
│  GitShowProvider     — TextDocumentContentProvider (left)    │
│  BlameHoverProvider  — per-line blame hover on both panes    │
│  ChangedFilesProvider — WebviewView for the sidebar          │
│  ActiveDiffTracker   — maintains the activeDiff context key  │
└──────────────────────────────────────────────────────────────┘
```

The left pane is a virtual document with the `gitdiff:` scheme:

```
gitdiff:/<repo-relative-path>?ref=<full-sha>&repo=<absolute-repo-root>[&branch=<branch>]
```

The ref is pinned to a verified 40-char SHA at open time (so the left pane is reproducible), the repo root is encoded explicitly (so multi-root and nested-repo workspaces resolve correctly), and the file path stays in the URI's path (so language detection just works). When you compare against a branch, the original branch name is preserved in `branch=` so **Refresh** can re-resolve it to the current tip; diffs opened against a specific commit omit `branch=` and stay pinned. All three values round-trip through `URLSearchParams`, so `/`, `?`, `#`, `&`, `%`, spaces, and non-ASCII characters survive intact. The right pane is the unmodified `file:` URI for the workspace file — that's why edit and save behave normally.

## Development

```bash
npm install
npm run compile      # tsc
npm run watch        # incremental build
npm test             # integration tests (VS Code test host)
npm run test:unit    # unit tests (mocha + ts-node)
npm run package      # build a .vsix
```

Press **F5** in VS Code to launch an Extension Development Host with the extension loaded.

## License

MIT
