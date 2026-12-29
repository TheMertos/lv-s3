import {
  AccessLogMiddleware,
  formatAccessLine,
  setAccessLogSink,
} from './access-log.middleware';
import type { Request, Response } from 'express';
import { EventEmitter } from 'events';

function fakeReq(over: Partial<Record<string, unknown>> = {}): Request {
  return {
    method: 'GET',
    path: '/bkt/some/key.pdf',
    originalUrl:
      '/bkt/some/key.pdf?X-Amz-Signature=DEADBEEF&X-Amz-Credential=AKIASECRET%2F2026&X-Amz-Security-Token=TOKEN',
    headers: {
      authorization:
        'AWS4-HMAC-SHA256 Credential=AKIASECRET/20260101/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=DEADBEEF',
      'x-amz-security-token': 'TOKEN',
      'x-amz-request-id': undefined,
      'user-agent': 'aws-cli/2',
    },
    ip: '203.0.113.7',
    ...over,
  } as unknown as Request;
}

function fakeRes(status = 200, bytes = 1234): Response & EventEmitter {
  const e = new EventEmitter() as Response & EventEmitter;
  (e as unknown as { statusCode: number }).statusCode = status;
  (e as unknown as { getHeader: (n: string) => unknown }).getHeader = (
    n: string,
  ) => (n.toLowerCase() === 'content-length' ? String(bytes) : undefined);
  (e as unknown as { setHeader: (n: string, v: string) => void }).setHeader =
    () => undefined;
  return e;
}

describe('formatAccessLine', () => {
  it('is one JSON object with the documented fields', () => {
    const line = formatAccessLine({
      method: 'GET',
      path: '/bkt/k',
      status: 200,
      durationMs: 12.34,
      bytes: 99,
      ip: '203.0.113.7',
      requestId: 'abc123',
    });
    expect(JSON.parse(line)).toEqual({
      msg: 'access',
      method: 'GET',
      path: '/bkt/k',
      status: 200,
      ms: 12,
      bytes: 99,
      ip: '203.0.113.7',
      id: 'abc123',
    });
    expect(line).not.toContain('\n');
  });

  it('escapes control characters in the path so a hostile key cannot forge a second log line', () => {
    const line = formatAccessLine({
      method: 'GET',
      path: '/bkt/evil\n{"msg":"access","status":200,"forged":true}',
      status: 404,
      durationMs: 1,
      bytes: 0,
      ip: '1.2.3.4',
      requestId: 'x',
    });
    expect(line.split('\n')).toHaveLength(1);
    expect(JSON.parse(line).forged).toBeUndefined();
  });

  it('caps the path length', () => {
    const line = formatAccessLine({
      method: 'GET',
      path: '/' + 'a'.repeat(5000),
      status: 200,
      durationMs: 1,
      bytes: 0,
      ip: '1.2.3.4',
      requestId: 'x',
    });
    expect(JSON.parse(line).path.length).toBeLessThanOrEqual(1100);
  });
});

describe('AccessLogMiddleware', () => {
  const lines: string[] = [];
  const mw = new AccessLogMiddleware();
  beforeEach(() => setAccessLogSink((l) => lines.push(l)));
  afterAll(() => setAccessLogSink(null));
  beforeEach(() => (lines.length = 0));

  it('logs once the response has finished, with status and bytes', () => {
    const res = fakeRes(404, 321);
    mw.use(fakeReq(), res, () => undefined);
    expect(lines).toHaveLength(0); // nothing before the response is done
    res.emit('finish');
    expect(lines).toHaveLength(1);
    const o = JSON.parse(lines[0]);
    expect(o).toMatchObject({
      method: 'GET',
      status: 404,
      bytes: 321,
      ip: '203.0.113.7',
    });
  });

  it('NEVER contains the query string, the Authorization header, a signature, a credential or a token', () => {
    const res = fakeRes();
    mw.use(fakeReq(), res, () => undefined);
    res.emit('finish');
    const line = lines.join('\n');
    for (const secret of [
      'DEADBEEF',
      'AKIASECRET',
      'TOKEN',
      'X-Amz-',
      'Authorization',
      'AWS4-HMAC',
      'Signature',
      'aws-cli',
    ]) {
      expect(line).not.toContain(secret);
    }
    expect(JSON.parse(line).path).toBe('/bkt/some/key.pdf');
  });

  it('assigns a correlation id and exposes it as x-amz-request-id', () => {
    const res = fakeRes();
    const set = jest.spyOn(res, 'setHeader');
    mw.use(fakeReq(), res, () => undefined);
    res.emit('finish');
    const id = JSON.parse(lines[0]).id as string;
    expect(id).toMatch(/^[A-Z0-9]{16}$/);
    expect(set).toHaveBeenCalledWith('x-amz-request-id', id);
  });

  it('ignores a request id supplied by the client (it could carry log-forging or oversized text)', () => {
    const res = fakeRes();
    const set = jest.spyOn(res, 'setHeader');
    mw.use(
      fakeReq({
        headers: { 'x-amz-request-id': 'EVIL\n{"msg":"access","forged":true}' },
      }),
      res,
      () => undefined,
    );
    res.emit('finish');
    const id = JSON.parse(lines[0]).id as string;
    expect(id).toMatch(/^[0-9A-F]{16}$/);
    expect(id).not.toContain('EVIL');
    expect(set).toHaveBeenCalledWith('x-amz-request-id', id);
    expect(lines.join('')).not.toContain('forged');
  });

  it('logs an aborted request too (connection closed before finish), once', () => {
    const res = fakeRes(200, 0);
    mw.use(fakeReq(), res, () => undefined);
    res.emit('close');
    res.emit('close');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).aborted).toBe(true);
  });

  it('does not log health probes (they would drown the log)', () => {
    const res = fakeRes();
    mw.use(
      fakeReq({ path: '/health', originalUrl: '/health' }),
      res,
      () => undefined,
    );
    res.emit('finish');
    expect(lines).toHaveLength(0);
  });

  it('a failing sink never breaks the request', () => {
    const bad = new AccessLogMiddleware();
    setAccessLogSink(() => {
      throw new Error('disk full');
    });
    const res = fakeRes();
    let nextCalled = false;
    bad.use(fakeReq(), res, () => (nextCalled = true));
    expect(() => res.emit('finish')).not.toThrow();
    expect(nextCalled).toBe(true);
  });
});
