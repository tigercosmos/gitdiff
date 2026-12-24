import { execFile, ExecFileOptions } from 'child_process';

export interface ExecResult {
  stdout: Buffer;
  stderr: Buffer;
  /** Exit code; -1 if the process failed to spawn. */
  code: number;
}

export class ExecError extends Error {
  constructor(
    message: string,
    public readonly code: number,
    public readonly stderr: string,
    public readonly args: readonly string[],
  ) {
    super(message);
    this.name = 'ExecError';
  }
}

export interface ExecGitOptions {
  allowNonZero?: boolean;
  maxBuffer?: number;
  input?: string | Buffer;
}

/**
 * The caller's environment, less the variables that change what a pathspec
 * means: with `GIT_LITERAL_PATHSPECS` set, `:(literal)a.txt` names a file that
 * does not exist, and Revert would delete `a.txt` instead of restoring it.
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_(LITERAL|GLOB|NOGLOB|ICASE)_PATHSPECS$/i.test(key)) delete env[key];
  }
  return env;
}

export function execGit(
  gitPath: string,
  args: readonly string[],
  cwd: string,
  options: ExecGitOptions = {},
): Promise<ExecResult> {
  const opts: ExecFileOptions = {
    cwd,
    maxBuffer: options.maxBuffer ?? 50 * 1024 * 1024,
    encoding: 'buffer',
    windowsHide: true,
    // GIT_OPTIONAL_LOCKS=0: our git calls are background reads and must not
    // take optional locks (e.g. the index refresh lock), or they can race
    // VS Code's built-in git extension / the user's own terminal git and
    // fail with "index.lock exists".
    env: { ...gitEnv(), GIT_OPTIONAL_LOCKS: '0' },
  };
  return new Promise((resolve, reject) => {
    const child = execFile(gitPath, [...args], opts, (err, stdout, stderr) => {
      const out = stdout as unknown as Buffer;
      const errBuf = stderr as unknown as Buffer;

      if (err) {
        const e = err as NodeJS.ErrnoException & { code?: number | string };
        // Spawn failure (e.g. ENOENT) — string code; always reject.
        if (typeof e.code === 'string') {
          reject(
            new ExecError(
              `git ${args.join(' ')} failed: ${e.message}`,
              -1,
              errBuf.toString('utf8'),
              args,
            ),
          );
          return;
        }
        // Non-zero exit — numeric code on the Error.
        const exit = typeof e.code === 'number' ? e.code : 1;
        if (options.allowNonZero) {
          resolve({ stdout: out, stderr: errBuf, code: exit });
          return;
        }
        reject(
          new ExecError(
            `git ${args.join(' ')} failed: ${errBuf.toString('utf8').trim() || err.message}`,
            exit,
            errBuf.toString('utf8'),
            args,
          ),
        );
        return;
      }
      resolve({ stdout: out, stderr: errBuf, code: 0 });
    });
    if (options.input !== undefined) {
      child.stdin?.on('error', () => {
        // The execFile callback above reports git failures; avoid an
        // unhandled stdin EPIPE if git exits before consuming provided input.
      });
      child.stdin?.end(options.input);
    }
  });
}
