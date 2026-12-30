// Fuller stub of `vscode` for unit tests that import modules touching more of
// the API surface than just `workspace.getConfiguration`. We export only what
// changedFilesProvider needs to be `require()`d — without instantiating its
// class, no EventEmitter etc. are actually constructed at module load.
export interface StubWorkspaceFolder {
  uri: Uri;
  name: string;
  index: number;
}

export const workspace = {
  getConfiguration(_section?: string) {
    return {
      get<T>(_key: string, fallback?: T): T | undefined {
        return fallback;
      },
    };
  },
  /** Tests assign this; VS Code leaves it undefined when no folder is open. */
  workspaceFolders: undefined as StubWorkspaceFolder[] | undefined,
  /**
   * Mirrors VS Code: the open folder that contains `uri`, or undefined when
   * the resource lives outside every folder. Containment is by path prefix,
   * with a folder counting as containing itself.
   */
  getWorkspaceFolder(uri: Uri): StubWorkspaceFolder | undefined {
    return (workspace.workspaceFolders ?? []).find((f) => {
      const root = f.uri.fsPath.replace(/\/+$/, '');
      return uri.fsPath === root || uri.fsPath.startsWith(root + '/');
    });
  },
  onDidSaveTextDocument(_cb: (doc: unknown) => void) {
    return { dispose() {} };
  },
  onDidCloseTextDocument(_cb: (doc: unknown) => void) {
    return { dispose() {} };
  },
  textDocuments: [] as Array<{ uri: Uri; isDirty: boolean }>,
  createFileSystemWatcher(_pattern: unknown) {
    const sub = () => ({ dispose() {} });
    return {
      onDidChange: sub,
      onDidCreate: sub,
      onDidDelete: sub,
      dispose() {},
    };
  },
};

export class RelativePattern {
  constructor(
    readonly base: Uri,
    readonly pattern: string,
  ) {}
}

export const commands = {
  async executeCommand(_command: string, ..._args: unknown[]): Promise<unknown> {
    return undefined;
  },
};

export const window = {
  /** Tests assign this; VS Code leaves it undefined when no editor is focused. */
  activeTextEditor: undefined as { document: { uri: Uri } } | undefined,
  /** Tests assign `activeTab`; VS Code leaves it undefined when no tab is open. */
  tabGroups: { activeTabGroup: { activeTab: undefined as { input: unknown } | undefined } },
  showErrorMessage(_msg: string) {
    return Promise.resolve(undefined);
  },
  showWarningMessage(_msg: string) {
    return Promise.resolve(undefined);
  },
  showInformationMessage(_msg: string) {
    return Promise.resolve(undefined);
  },
};

export class TabInputText {
  constructor(readonly uri: Uri) {}
}
export class TabInputCustom extends TabInputText {}
export class TabInputNotebook extends TabInputText {}
export class TabInputTextDiff {
  constructor(
    readonly original: Uri,
    readonly modified: Uri,
  ) {}
}
export class TabInputNotebookDiff extends TabInputTextDiff {}

export enum QuickPickItemKind {
  Separator = -1,
  Default = 0,
}

export class EventEmitter<T> {
  private listeners: Array<(e: T) => void> = [];
  readonly event = (cb: (e: T) => void) => {
    this.listeners.push(cb);
    return { dispose: () => {} };
  };
  fire(e: T): void {
    for (const l of this.listeners) l(e);
  }
  dispose(): void {
    this.listeners = [];
  }
}

export class Uri {
  readonly scheme: string;
  readonly path: string;
  readonly query: string;

  static file(p: string): Uri {
    return new Uri('file', p, '', p);
  }
  static from(parts: { scheme?: string; path?: string; query?: string }): Uri {
    return new Uri(parts.scheme ?? '', parts.path ?? '', parts.query ?? '');
  }
  constructor(
    schemeOrFsPath: string,
    path = '',
    query = '',
    public readonly fsPath = '',
  ) {
    this.scheme = path ? schemeOrFsPath : '';
    this.path = path || schemeOrFsPath;
    this.query = query;
  }
  toString(): string {
    const query = this.query ? `?${this.query}` : '';
    return `${this.scheme}:${this.path}${query}`;
  }
}

export class MarkdownString {
  value = '';
  isTrusted: boolean | undefined;

  constructor(value?: string, _supportThemeIcons?: boolean) {
    this.value = value ?? '';
  }

  appendMarkdown(value: string): MarkdownString {
    this.value += value;
    return this;
  }

  appendText(value: string): MarkdownString {
    this.value += value;
    return this;
  }
}

export class Hover {
  constructor(public readonly contents: unknown) {}
}
