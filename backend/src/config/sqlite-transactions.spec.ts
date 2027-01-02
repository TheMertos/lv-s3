import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DataSource, EntitySchema } from 'typeorm';
import { makeSqliteTransactionsSafe } from './database-config';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('makeSqliteTransactionsSafe', () => {
  let dir: string;
  let first: DataSource;
  let second: DataSource;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-s3-sqlite-'));
    const options = {
      type: 'sqlite' as const,
      database: path.join(dir, 'app.db'),
      enableWAL: true,
      busyTimeout: 5000,
    };
    first = await new DataSource(options).initialize();
    second = await new DataSource(options).initialize();
    await first.query(
      'CREATE TABLE counters (key TEXT PRIMARY KEY, hits INTEGER)',
    );
  });

  afterEach(async () => {
    await first.destroy();
    await second.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lets a read-then-write transaction wait for the other connection instead of failing with SQLITE_BUSY', async () => {
    makeSqliteTransactionsSafe();
    let otherWrite: Promise<unknown> = Promise.resolve();
    // The throttle counter's pattern: read, then write, while the other app's connection writes in between.
    await first.transaction(async (em) => {
      await em.query('SELECT hits FROM counters WHERE key = ?', ['a']);
      otherWrite = second.query("INSERT INTO counters VALUES ('b', 1)");
      await new Promise((resolve) => setTimeout(resolve, 50));
      await em.query("INSERT INTO counters VALUES ('a', 1)");
    });
    await otherWrite;

    expect(await second.query('SELECT key FROM counters ORDER BY key')).toEqual(
      [{ key: 'a' }, { key: 'b' }],
    );
  });

  it('runs transactions on one shared connection one after another instead of nesting them', async () => {
    makeSqliteTransactionsSafe();
    const order: string[] = [];
    const run = (key: string) =>
      first.transaction(async (em) => {
        order.push(`begin ${key}`);
        await em.query('SELECT hits FROM counters WHERE key = ?', [key]);
        await new Promise((resolve) => setTimeout(resolve, 20));
        await em.query('INSERT INTO counters VALUES (?, 1)', [key]);
        order.push(`end ${key}`);
      });
    const failing = first
      .transaction(async (em) => {
        await em.query("INSERT INTO counters VALUES ('x', 1)");
        throw new Error('rolled back');
      })
      .catch((error: Error) => error.message);

    await Promise.all([run('a'), failing, run('b')]);

    expect(await failing).toBe('rolled back');
    expect(order).toEqual(['begin a', 'end a', 'begin b', 'end b']);
    expect(await first.query('SELECT key FROM counters ORDER BY key')).toEqual([
      { key: 'a' },
      { key: 'b' },
    ]);
  });

  it('serialises repository save() calls too: parallel saves and transactions on one connection must not crash', async () => {
    makeSqliteTransactionsSafe();
    const Row = new EntitySchema<{ id: string; n: number }>({
      name: 'rows',
      columns: {
        id: { type: String, primary: true },
        n: { type: Number },
      },
    });
    const ds = await new DataSource({
      type: 'sqlite',
      database: path.join(dir, 'rows.db'),
      entities: [Row],
      synchronize: true,
    }).initialize();
    try {
      const repo = ds.getRepository(Row);
      const jobs: Promise<unknown>[] = [];
      for (let i = 0; i < 64; i++) {
        jobs.push(
          sleep(i % 7)
            .then(() => repo.save({ id: `s${i}`, n: i }))
            .then(() => repo.save({ id: `t${i}`, n: i })),
        );
        if (i % 4 === 0) {
          jobs.push(
            ds.transaction(async (em) => {
              await em.save(Row, { id: `x${i}`, n: i });
              await new Promise((r) => setTimeout(r, 2));
            }),
          );
        }
        // the S3 throttle counter: a read-then-write transaction on every request
        jobs.push(
          ds.transaction(async (em) => {
            await em.query('SELECT count(*) FROM rows');
            await sleep(i % 3);
            await em.query('UPDATE rows SET n = n WHERE id = ?', ['s0']);
          }),
        );
      }
      const results = await Promise.allSettled(jobs);
      expect(
        results
          .filter((r) => r.status === 'rejected')
          .map((r) => String((r as PromiseRejectedResult).reason)),
      ).toEqual([]);
      expect(await repo.count()).toBe(128 + 16);
    } finally {
      await ds.destroy();
    }
  });

  it('a save() that is starting its transaction and a transaction() that starts right then do not nest their BEGINs', async () => {
    makeSqliteTransactionsSafe();
    const Row = new EntitySchema<{ id: string; n: number }>({
      name: 'rows2',
      columns: { id: { type: String, primary: true }, n: { type: Number } },
    });
    const ds = await new DataSource({
      type: 'sqlite',
      database: path.join(dir, 'rows2.db'),
      entities: [Row],
      synchronize: true,
    }).initialize();
    try {
      const runner = ds.createQueryRunner();
      const failures: string[] = [];
      for (let round = 0; round < 40; round++) {
        const saving = ds
          .getRepository(Row)
          .save({ id: `r${round}`, n: round })
          .catch((e: Error) => failures.push(e.message));
        // step into the window between "transaction active" and the BEGIN having run
        for (let spin = 0; spin < 200 && !runner.isTransactionActive; spin++) {
          await new Promise((r) => setImmediate(r));
        }
        const other = ds
          .transaction(async (em) => {
            await em.save(Row, { id: `t${round}`, n: round });
          })
          .catch((e: Error) => failures.push(e.message));
        await Promise.all([saving, other]);
      }
      expect(failures).toEqual([]);
      expect(await ds.getRepository(Row).count()).toBe(80);
    } finally {
      await ds.destroy();
    }
  });
});
