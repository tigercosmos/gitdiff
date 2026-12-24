import * as assert from 'assert';
import { RegexScanner, RegexTimeoutError } from '../../src/util/regexScan';

const EVIL = /^(a+)+$/m;
const EVIL_TEXT = `${'a'.repeat(40)}!`;

describe('RegexScanner', () => {
  it('tests several texts at once against the pattern and its flags', async () => {
    const scanner = new RegexScanner(/^foo/im);
    const got = await Promise.all(['x\nFOO', 'bar', 'foo'].map((t) => scanner.test(t)));
    assert.deepStrictEqual(got, [true, false, true]);
    scanner.dispose();
  });

  it('gives up on a runaway pattern without blocking this thread', async () => {
    const scanner = new RegexScanner(EVIL, 200);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    try {
      const queued = [scanner.test(EVIL_TEXT), scanner.test('aaa')];
      for (const p of queued) await assert.rejects(p, RegexTimeoutError);
      assert.ok(ticks > 3, `event loop was blocked (${ticks} ticks)`);
    } finally {
      clearInterval(timer);
      scanner.dispose();
    }
  });

  it('reports a worker that died between two tests as such, not as a slow pattern', async () => {
    const scanner = new RegexScanner(/a/);
    assert.strictEqual(await scanner.test('a'), true);
    await (scanner as unknown as { worker: { terminate(): Promise<number> } }).worker.terminate();
    await assert.rejects(scanner.test('a'), /worker stopped/);
  });

  it('rejects instead of hanging when used after dispose', async () => {
    const scanner = new RegexScanner(/a/);
    scanner.dispose();
    await assert.rejects(scanner.test('a'));
  });
});
