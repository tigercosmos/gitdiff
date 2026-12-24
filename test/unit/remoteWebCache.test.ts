import * as assert from 'assert';
import { RemoteWebCache } from '../../src/remoteWebCache';

describe('RemoteWebCache', () => {
  it('picks up a remote added after the first lookup, once the entry expires', async () => {
    const now = Date.now;
    let clock = 1_000;
    Date.now = () => clock;
    try {
      let url: string | undefined;
      let calls = 0;
      const cache = new RemoteWebCache({
        remoteUrl: async () => {
          calls++;
          return url;
        },
      });
      assert.strictEqual(await cache.get('/repo'), undefined);
      url = 'https://github.com/o/r.git';
      assert.strictEqual(await cache.get('/repo'), undefined);
      assert.strictEqual(calls, 1, 'cached at first');
      clock += 61_000;
      assert.ok(await cache.get('/repo'));
    } finally {
      Date.now = now;
    }
  });
});
