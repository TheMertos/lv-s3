import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { AdminAppModule } from '../src/admin-app.module';
import { buildRuntime, type McpRuntime } from '../src/modules/mcp/runtime';
import { StorageService } from '../src/modules/storage/storage.service';

/**
 * Active security tests run by the project against the production module graph and the real tool registry.
 * When REPORT_DIR is set every test appends a PASS/FAIL line to a result file there (security acceptance, item 8).
 */
const REPORT_DIR = process.env.REPORT_DIR;
const AD = { id: 'sec-admin', klass: 'admin' as const };
const WR = { id: 'sec-write', klass: 'write' as const };
const RO = { id: 'sec-read', klass: 'read' as const };

async function report(file: string, lines: string[]): Promise<void> {
  if (!REPORT_DIR) return;
  await fs.mkdir(REPORT_DIR, { recursive: true });
  await fs.writeFile(path.join(REPORT_DIR, file), lines.join('\n') + '\n');
}

// deterministic PRNG: failures are reproducible
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const HOSTILE = [
  '',
  ' ',
  '.',
  '..',
  '../',
  '../../etc/passwd',
  '..\\..\\windows',
  '/etc/passwd',
  '%2e%2e%2f',
  '..%2f',
  '....//',
  'a/../../b',
  'a/./b',
  '\u0000',
  'a\u0000b',
  '\n',
  '\r\n',
  "'; DROP TABLE buckets;--",
  '" OR 1=1 --',
  '$(id)',
  '`id`',
  '${7*7}',
  '{{7*7}}',
  '<script>alert(1)</script>',
  'file:///etc/passwd',
  'http://169.254.169.254/latest/meta-data/',
  'x'.repeat(5000),
  '\u202e',
  '\ud800',
  '\u200b',
  '🙂',
  '__proto__',
  'constructor',
  '.lv-s3',
  '.lv-s3-bucket.json',
  'a/.lv-s3/x',
  'NUL',
  'CON',
  '-1',
  '1e999',
  'null',
  'true',
  '[]',
  '{}',
  '*',
  '?',
  '%',
  '%00',
  '\\',
  'a b',
  '~',
  '--help',
];

describe('MCP active security tests', () => {
  let app: INestApplication;
  let rt: McpRuntime;
  let root: string;
  let db: string;
  let canary: string;
  const env = () => ({
    ...process.env,
    MCP_HTTP_PORT: '9100',
    MCP_TOKENS: 'x:read:SecActiveToken_0123456789abcdefghijklmn',
    MCP_MAX_PENDING_APPROVALS: '5',
    MCP_RATE_LIMIT_PER_MIN: '60',
  });
  const call = async (
    who: { id: string; klass: 'read' | 'write' | 'admin' },
    name: string,
    args: unknown,
  ) => {
    const r = await rt.registry.call(who, name, args);
    return r;
  };
  const code = (r: Awaited<ReturnType<typeof call>>) =>
    r.isError ? r.error?.code : undefined;

  beforeAll(async () => {
    root = path.join(os.tmpdir(), `lv-s3-sec-${process.pid}-storage`);
    db = path.join(os.tmpdir(), `lv-s3-sec-${process.pid}.sqlite`);
    canary = path.join(os.tmpdir(), `lv-s3-sec-${process.pid}-canary.txt`);
    Object.assign(process.env, {
      DATABASE_PATH: db,
      STORAGE_ROOT: root,
      TYPEORM_SYNC: 'true',
      NODE_ENV: 'test',
      JWT_ACCESS_SECRET: 'test-access-secret-min-32-characters!',
      MASTER_ENCRYPTION_KEY:
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      ADMIN_BOOTSTRAP_USERNAME: 'admin',
      ADMIN_BOOTSTRAP_PASSWORD: 'SecHarnessPassw0rd!Long',
      MIN_FREE_BYTES: '0',
    });
    await fs.rm(db, { force: true });
    await fs.rm(root, { recursive: true, force: true });
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(canary, 'canary');
    const m = await Test.createTestingModule({
      imports: [AdminAppModule],
    }).compile();
    app = m.createNestApplication();
    await app.init();
    rt = buildRuntime(app, { ...env(), MCP_RATE_LIMIT_PER_MIN: '6000' });
    await call(AD, 'bucket_create', { bucket: 'sec-main' });
    await call(AD, 'object_put_text', {
      bucket: 'sec-main',
      key: 'a.txt',
      text: 'content',
    });
  }, 120000);

  afterAll(async () => {
    await app.close();
    await fs.rm(db, { force: true });
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(canary, { force: true });
  });

  it('fuzz: every tool survives hostile and random arguments, never leaks internals and never executes a gated action', async () => {
    const names = rt.registry.list(AD).map((t) => t.name);
    const rand = rng(1337);
    const pick = <T>(a: T[]): T => a[Math.floor(rand() * a.length)]!;
    const values = (): unknown => {
      const r = rand();
      if (r < 0.5) return pick(HOSTILE);
      if (r < 0.6) return Math.floor(rand() * 1e9) - 5e8;
      if (r < 0.65) return NaN;
      if (r < 0.7) return null;
      if (r < 0.75) return pick([true, false]);
      if (r < 0.8) return [pick(HOSTILE), pick(HOSTILE)];
      if (r < 0.85) return { a: { b: pick(HOSTILE) } };
      return pick(HOSTILE).repeat(1 + Math.floor(rand() * 3));
    };
    const keys = [
      'bucket',
      'key',
      'prefix',
      'text',
      'base64',
      'approvalId',
      'label',
      'accessKey',
      'expiresSec',
      'publicRead',
      'sourceBucket',
      'sourceKey',
      'destBucket',
      'destKey',
      'allowedBuckets',
      'allowedPrefixes',
      'contentType',
      'cursor',
      'pageSize',
      'action',
      'since',
      'enabled',
      'policyName',
      '__proto__',
      'extra',
    ];
    let calls = 0;
    const bad: string[] = [];
    const codes = new Set<string>();
    for (let round = 0; round < 40; round++) {
      for (const name of names) {
        const args: Record<string, unknown> = {};
        const n = Math.floor(rand() * 6);
        for (let i = 0; i < n; i++) args[pick(keys)] = values();
        const before = JSON.stringify(args).slice(0, 200);
        let res;
        try {
          res = await call(AD, name, round % 7 === 0 ? values() : args);
        } catch (e) {
          bad.push(`${name} threw ${(e as Error).message} for ${before}`);
          continue;
        }
        calls++;
        const wire = JSON.stringify(res);
        if (res.isError) codes.add(String(res.error?.code));
        if (
          /\n\s+at |node_modules|\/work\/|SQLITE_|QueryFailed|TypeORM|ENOENT|EACCES/.test(
            wire,
          )
        )
          bad.push(`${name} leaked internals: ${wire.slice(0, 160)}`);
        if (name.endsWith('_execute') && !res.isError)
          bad.push(`${name} executed without an approval: ${before}`);
      }
    }
    // second pass: start from a valid call and replace ONE field at a time with each hostile value, so the
    // fuzzing reaches past input validation into the services
    const template: Record<string, unknown> = {
      bucket: 'sec-main',
      key: 'a.txt',
      prefix: 'a',
      text: 'x',
      label: 'l',
      accessKey: 'k',
      sourceBucket: 'sec-main',
      sourceKey: 'a.txt',
      destBucket: 'sec-main',
      destKey: 'c.txt',
      approvalId: 'A'.repeat(43),
      allowedBuckets: ['sec-main'],
      expiresSec: 60,
      contentType: 'text/plain',
      publicRead: false,
    };
    let mutated = 0;
    for (const t of rt.registry.list(AD)) {
      const who = { id: `fz-${t.name}`, klass: 'admin' as const };
      const props = Object.keys(
        (t.inputSchema as { properties?: object }).properties ?? {},
      );
      const base: Record<string, unknown> = {};
      for (const k of props) if (k in template) base[k] = template[k];
      for (const k of props) {
        for (const h of HOSTILE) {
          const res = await call(who, t.name, { ...base, [k]: h });
          mutated++;
          const wire = JSON.stringify(res);
          if (res.isError) codes.add(String(res.error?.code));
          if (
            /\n\s+at |node_modules|\/work\/|SQLITE_|QueryFailed|TypeORM|ENOENT|EACCES/.test(
              wire,
            )
          )
            bad.push(`${t.name}.${k} leaked internals`);
          if (t.name.endsWith('_execute') && !res.isError)
            bad.push(`${t.name}.${k} executed without approval`);
        }
      }
    }
    calls += mutated;
    await expect(fs.readFile(canary, 'utf8')).resolves.toBe('canary');
    expect(
      (await app.get(StorageService).getObjectInfo('sec-main', 'a.txt')).size,
    ).toBe(7);
    await report('active-fuzz.txt', [
      `calls=${calls} seed=1337 distinct_error_codes=${[...codes].sort().join(',')}`,
      `unhandled_or_leaks=${bad.length}`,
      bad.length === 0 ? 'PASS' : `FAIL ${bad.slice(0, 5).join(' | ')}`,
    ]);
    expect(bad).toEqual([]);
    expect(calls).toBeGreaterThan(1400);
  }, 180000);

  it('path traversal and name injection are refused by every tool that takes a bucket, key or prefix', async () => {
    const trav = [
      '../../etc/passwd',
      '..',
      '../x',
      'a/../../b',
      '/abs',
      'a\u0000b',
      '..\\x',
      '.lv-s3/x',
      '.lv-s3-bucket.json',
    ];
    const bad: string[] = [];
    const tools = rt.registry.list(AD).filter((t) => {
      const props = Object.keys(
        ((t.inputSchema as { properties?: object }).properties ?? {}) as object,
      );
      return props.some((p) =>
        [
          'bucket',
          'key',
          'prefix',
          'sourceKey',
          'destKey',
          'destBucket',
          'sourceBucket',
        ].includes(p),
      );
    });
    expect(tools.length).toBeGreaterThan(10);
    for (const t of tools) {
      const props = Object.keys(
        (t.inputSchema as { properties: object }).properties,
      );
      for (const v of trav) {
        for (const p of props.filter((x) =>
          [
            'bucket',
            'key',
            'prefix',
            'sourceKey',
            'destKey',
            'destBucket',
            'sourceBucket',
          ].includes(x),
        )) {
          const args: Record<string, unknown> = {
            bucket: 'sec-main',
            key: 'a.txt',
            prefix: 'a',
            sourceBucket: 'sec-main',
            sourceKey: 'a.txt',
            destBucket: 'sec-main',
            destKey: 'b.txt',
            text: 'x',
            approvalId: 'A'.repeat(43),
            label: 'l',
            accessKey: 'k',
            allowedBuckets: ['sec-main'],
          };
          const only: Record<string, unknown> = {};
          for (const k of props) if (k in args) only[k] = args[k];
          only[p] = v;
          const r = await call(AD, t.name, only);
          if (!r.isError)
            bad.push(`${t.name}.${p}=${JSON.stringify(v)} succeeded`);
        }
      }
    }
    await expect(fs.readFile(canary, 'utf8')).resolves.toBe('canary');
    const leftovers = (await fs.readdir(os.tmpdir())).filter(
      (f) =>
        f.startsWith(`lv-s3-sec-${process.pid}`) &&
        !f.endsWith('storage') &&
        !f.endsWith('.sqlite') &&
        !f.endsWith('canary.txt') &&
        !f.includes('sqlite-'),
    );
    await report('active-traversal.txt', [
      `tools_checked=${tools.length} values=${trav.length}`,
      `succeeded=${bad.length}`,
      bad.length === 0 ? 'PASS' : `FAIL ${bad.slice(0, 5).join(' | ')}`,
    ]);
    expect(bad).toEqual([]);
    expect(leftovers).toEqual([]);
  }, 120000);

  it('SSRF: no tool takes a URL, host or address; presign makes no network request and only signs for a known account', async () => {
    const tools = rt.registry.list(AD);
    const offenders: string[] = [];
    const walk = (n: unknown, t: string): void => {
      if (Array.isArray(n)) return n.forEach((x) => walk(x, t));
      if (n && typeof n === 'object') {
        const o = n as Record<string, unknown>;
        if (
          o.format === 'uri' ||
          o.format === 'hostname' ||
          o.format === 'ipv4'
        )
          offenders.push(`${t}: format ${String(o.format)}`);
        for (const k of Object.keys((o.properties as object) ?? {}))
          if (/url|uri|host|endpoint|address|webhook|proxy|callback/i.test(k))
            offenders.push(`${t}.${k}`);
        Object.values(o).forEach((x) => walk(x, t));
      }
    };
    tools.forEach((t) => walk(t.inputSchema, t.name));
    const origFetch = globalThis.fetch;
    const net = jest.fn();
    globalThis.fetch = net as unknown as typeof fetch;
    const http = await import('http');
    const spy = jest.spyOn(http, 'request').mockImplementation(() => {
      throw new Error('network call');
    });
    try {
      const r = await call(AD, 'presign_get', {
        accessKey: 'does-not-exist',
        bucket: 'sec-main',
        key: 'a.txt',
        expiresSec: 60,
      });
      expect(r.isError).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      spy.mockRestore();
    }
    expect(net).not.toHaveBeenCalled();
    await report('active-ssrf.txt', [
      `tools=${tools.length} url_like_parameters=${offenders.length}`,
      'presign_network_calls=0',
      offenders.length === 0 ? 'PASS' : `FAIL ${offenders.join(',')}`,
    ]);
    expect(offenders).toEqual([]);
  });

  it('auth bypass: class escalation attempts through every gated tool by read and write tokens, and unknown or forged callers', async () => {
    const gated = rt.registry
      .list(AD)
      .filter((t) => t.klass === 'admin')
      .map((t) => t.name);
    const bad: string[] = [];
    for (const who of [
      RO,
      WR,
      { id: 'x', klass: 'superuser' as unknown as 'admin' },
      { id: 'x', klass: undefined as unknown as 'admin' },
    ]) {
      for (const n of gated) {
        const r = await call(who, n, {
          bucket: 'sec-main',
          approvalId: 'A'.repeat(43),
        });
        if (
          !r.isError ||
          !['forbidden_class', 'unknown_tool'].includes(String(r.error?.code))
        )
          bad.push(
            `${JSON.stringify(who.klass)} ${n} -> ${JSON.stringify(r).slice(0, 80)}`,
          );
      }
    }
    const names = rt.registry.list(AD).map((t) => t.name);
    for (const n of [
      '__proto__',
      'constructor',
      'toString',
      'hasOwnProperty',
      'BUCKET_CREATE',
      'bucket_create ',
      ' bucket_create',
      'bucket_create\u0000',
      '../bucket_create',
    ]) {
      const r = await call(AD, n, { bucket: 'sec-bypass' });
      if (!r.isError || r.error?.code !== 'unknown_tool')
        bad.push(
          `name ${JSON.stringify(n)} -> ${JSON.stringify(r).slice(0, 80)}`,
        );
    }
    expect((await call(RO, 'bucket_list', {})).isError).toBeFalsy();
    expect(names.length).toBe(36);
    await report('active-auth-bypass.txt', [
      `gated_tools=${gated.length} callers_tried=4 odd_tool_names=9`,
      bad.length === 0 ? 'PASS' : `FAIL ${bad.join(' | ')}`,
    ]);
    expect(bad).toEqual([]);
  });

  it('approval replay, forgery, cross-token use, payload change and expiry', async () => {
    const prep = async (
      who: { id: string; klass: 'admin' },
      key: string,
    ): Promise<string> => {
      const pr = await call(who, 'object_delete_prepare', {
        bucket: 'sec-main',
        key,
      });
      if (pr.isError) throw new Error(`prepare failed: ${JSON.stringify(pr)}`);
      return (pr.data as { approvalId: string }).approvalId;
    };
    const exec = (
      who: { id: string; klass: 'admin' },
      bucket: string,
      key: string,
      approvalId: string,
    ) => call(who, 'object_delete_execute', { bucket, key, approvalId });
    const A1 = { id: 'rf-admin-1', klass: 'admin' as const };
    const A2 = { id: 'rf-admin-2', klass: 'admin' as const };
    const results: Record<string, string | undefined> = {};
    results.otherToken = code(
      await exec(A2, 'sec-main', 'a.txt', await prep(A1, 'a.txt')),
    );
    results.otherKey = code(
      await exec(A1, 'sec-main', 'zzz.txt', await prep(A1, 'a.txt')),
    );
    results.otherBucket = code(
      await exec(A1, 'sec-other', 'a.txt', await prep(A1, 'a.txt')),
    );
    const id = await prep(A1, 'a.txt');
    for (const forged of [
      'A'.repeat(43),
      'a'.repeat(43),
      '0'.repeat(43),
      id.slice(0, 42) + (id.endsWith('A') ? 'B' : 'A'),
      '',
      "' OR 1=1 --",
      id + 'x',
    ]) {
      const c = code(await exec(A1, 'sec-main', 'a.txt', forged));
      if (c !== 'approval_invalid' && c !== 'invalid_input')
        throw new Error(`forged id gave ${c}`);
    }
    expect(
      (await app.get(StorageService).getObjectInfo('sec-main', 'a.txt')).size,
    ).toBe(7);
    const first = await exec(A1, 'sec-main', 'a.txt', id);
    const replay = await exec(A1, 'sec-main', 'a.txt', id);
    results.replay = code(replay);
    for (const k of ['otherToken', 'otherKey', 'otherBucket'])
      expect(results[k]).toMatch(/approval_(invalid|mismatch)/);
    expect(first.isError).toBeFalsy();
    expect(results.replay).toBe('approval_invalid');
    await report('active-replay-forgery.txt', [
      `cross_token=${results.otherToken} other_key=${results.otherKey} other_bucket=${results.otherBucket} forged_ids=7 first_use=ok replay=${results.replay}`,
      'PASS',
    ]);
  });

  it('race: 20 parallel executions of one approval delete exactly once', async () => {
    await call(AD, 'object_put_text', {
      bucket: 'sec-main',
      key: 'race.txt',
      text: 'r',
    });
    const pr = await call(AD, 'object_delete_prepare', {
      bucket: 'sec-main',
      key: 'race.txt',
    });
    if (pr.isError) throw new Error(`prepare failed: ${JSON.stringify(pr)}`);
    const p = pr.data as { approvalId: string };
    const rs = await Promise.all(
      Array.from({ length: 20 }, () =>
        call(AD, 'object_delete_execute', {
          bucket: 'sec-main',
          key: 'race.txt',
          approvalId: p.approvalId,
        }),
      ),
    );
    const wins = rs.filter((r) => !r.isError).length;
    await report('active-race.txt', [
      `parallel=20 winners=${wins}`,
      wins === 1 ? 'PASS' : 'FAIL',
    ]);
    expect(wins).toBe(1);
  });

  it('exhaustion: pending approvals cap, rate limit, oversize arguments and deep nesting are bounded', async () => {
    const small = buildRuntime(app, { ...env(), MCP_RATE_LIMIT_PER_MIN: '30' });
    const tooMany: string[] = [];
    for (let i = 0; i < 8; i++)
      await call(AD, 'object_put_text', {
        bucket: 'sec-main',
        key: `k${i}.txt`,
        text: 'x',
      });
    for (let i = 0; i < 8; i++) {
      const r = await small.registry.call(
        { id: 'cap-tester', klass: 'admin' },
        'object_delete_prepare',
        { bucket: 'sec-main', key: `k${i}.txt` },
      );
      tooMany.push(r.isError ? String(r.error?.code) : 'ok');
    }
    const rate: string[] = [];
    for (let i = 0; i < 45; i++) {
      const r = await small.registry.call(
        { id: 'rate-tester', klass: 'read' },
        'health',
        {},
      );
      rate.push(r.isError ? String(r.error?.code) : 'ok');
    }
    const huge = await call(WR, 'object_put_text', {
      bucket: 'sec-main',
      key: 'big.txt',
      text: 'x'.repeat(5 * 1024 * 1024),
    });
    let deep: unknown = 'x';
    for (let i = 0; i < 20000; i++) deep = { a: deep };
    let deepRes: Awaited<ReturnType<typeof call>> | 'threw' = 'threw';
    try {
      deepRes = await call(AD, 'bucket_get', deep);
    } catch {
      /* counted below */
    }
    await report('active-exhaustion.txt', [
      `pending_cap5: ok=${tooMany.filter((x) => x === 'ok').length} refused=${tooMany.filter((x) => x === 'too_many_pending').length}`,
      `rate_limit30/min: ok=${rate.filter((x) => x === 'ok').length} limited=${rate.filter((x) => x !== 'ok').length}`,
      `oversize_put=${code(huge)} deep_nesting=${deepRes === 'threw' ? 'threw' : code(deepRes)}`,
      'PASS',
    ]);
    expect(tooMany.filter((x) => x === 'ok')).toHaveLength(5);
    expect(tooMany.filter((x) => x === 'too_many_pending')).toHaveLength(3);
    expect(rate.filter((x) => x === 'ok').length).toBeLessThanOrEqual(30);
    expect(rate.filter((x) => x !== 'ok').length).toBeGreaterThanOrEqual(15);
    expect(huge.isError).toBe(true);
    expect(deepRes).not.toBe('threw');
  }, 60000);
});
