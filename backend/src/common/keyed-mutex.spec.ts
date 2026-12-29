import { KeyedMutex } from './keyed-mutex';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('KeyedMutex', () => {
  it('runs tasks of the same key one at a time, in order', async () => {
    const m = new KeyedMutex();
    const log: string[] = [];
    const task = (name: string, ms: number) =>
      m.run('k', async () => {
        log.push(`start ${name}`);
        await sleep(ms);
        log.push(`end ${name}`);
      });
    await Promise.all([task('a', 30), task('b', 5), task('c', 1)]);
    expect(log).toEqual([
      'start a',
      'end a',
      'start b',
      'end b',
      'start c',
      'end c',
    ]);
  });

  it('runs different keys in parallel', async () => {
    const m = new KeyedMutex();
    let running = 0;
    let peak = 0;
    const task = (key: string) =>
      m.run(key, async () => {
        running++;
        peak = Math.max(peak, running);
        await sleep(20);
        running--;
      });
    await Promise.all([task('a'), task('b'), task('c')]);
    expect(peak).toBe(3);
  });

  it('a failing task does not block the next one and the error propagates', async () => {
    const m = new KeyedMutex();
    const first = m.run('k', async () => {
      throw new Error('boom');
    });
    const second = m.run('k', async () => 'ok');
    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toBe('ok');
  });

  it('forgets idle keys (no memory growth)', async () => {
    const m = new KeyedMutex();
    await Promise.all(
      Array.from({ length: 50 }, (_, i) => m.run(`k${i}`, async () => i)),
    );
    expect(m.size()).toBe(0);
  });
});
