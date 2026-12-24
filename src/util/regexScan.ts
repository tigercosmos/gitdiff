import { Worker } from 'worker_threads';

/** Longest a user's pattern may run on one file before the search gives up. */
const DEFAULT_TIMEOUT_MS = 2000;

const WORKER_SOURCE = `
const { parentPort, workerData } = require('worker_threads');
const re = new RegExp(workerData.source, workerData.flags);
parentPort.on('message', (text) => parentPort.postMessage(re.test(text)));
`;

export class RegexTimeoutError extends Error {
  constructor() {
    super('The search pattern takes too long to run. Try a simpler one.');
  }
}

/**
 * Tests a user-supplied pattern in a worker thread. A pattern with excessive
 * backtracking can spend minutes inside a single `test()`; on the extension
 * host's own thread nothing could interrupt it, and every extension would hang.
 */
export class RegexScanner {
  private readonly worker: Worker;
  private readonly started: Promise<void>;
  /** Tail of the queue: the worker handles one text at a time. */
  private last: Promise<unknown>;
  /** Why the scanner stopped working, once it has. */
  failure: Error | undefined;

  constructor(
    regex: RegExp,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {
    this.worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { source: regex.source, flags: regex.flags },
    });
    // Also between tests, when nothing else is listening.
    this.worker.on('error', (err: Error) => (this.failure ??= err));
    this.worker.on('exit', () => (this.failure ??= new Error('Search worker stopped.')));
    // Startup is awaited separately so it does not eat into the first timeout.
    this.started = new Promise((resolve, reject) => {
      this.worker.once('online', resolve);
      this.worker.once('error', reject);
      this.worker.once('exit', () => reject(new Error('Search worker stopped.')));
    });
    this.last = this.started.catch((err: Error) => {
      this.failure ??= err;
    });
  }

  test(text: string): Promise<boolean> {
    const run = this.last.then(() => this.started).then(() => this.testNow(text));
    this.last = run.catch(() => undefined);
    return run;
  }

  dispose(): void {
    this.failure ??= new Error('Search cancelled.');
    void this.worker.terminate();
  }

  private testNow(text: string): Promise<boolean> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const settle = (done: () => void): void => {
        clearTimeout(timer);
        this.worker.off('message', onMessage);
        this.worker.off('error', onError);
        this.worker.off('exit', onExit);
        done();
      };
      const fail = (err: Error): void => {
        this.failure ??= err;
        settle(() => reject(this.failure));
      };
      const onMessage = (matched: boolean): void => settle(() => resolve(matched));
      const onError = (err: Error): void => fail(err);
      const onExit = (): void => fail(new Error('Search worker stopped.'));
      const timer = setTimeout(() => {
        fail(new RegexTimeoutError());
        void this.worker.terminate();
      }, this.timeoutMs);
      this.worker.on('message', onMessage);
      this.worker.on('error', onError);
      this.worker.on('exit', onExit);
      this.worker.postMessage(text);
    });
  }
}
