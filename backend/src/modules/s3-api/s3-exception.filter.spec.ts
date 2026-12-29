import {
  BadRequestException,
  HttpException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { s3ErrorFor, S3ExceptionFilter } from './s3-exception.filter';

function mockHost(
  url = '/b/k?X-Amz-Signature=SECRETSIG&X-Amz-Credential=AKIA',
) {
  const res = {
    headersSent: false,
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: '',
    status(c: number) {
      this.statusCode = c;
      return this;
    },
    type() {
      return this;
    },
    setHeader(k: string, v: string) {
      this.headers[k] = v;
    },
    send(b: string) {
      this.body = b;
      return this;
    },
  };
  const req = { method: 'GET', originalUrl: url, url, headers: {} };
  const host = {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  };
  return { res, host: host as never };
}

describe('s3ErrorFor', () => {
  it.each([
    [new BadRequestException('x'), 400, 'InvalidRequest'],
    [new PayloadTooLargeException(), 413, 'EntityTooLarge'],
    [new ServiceUnavailableException(), 503, 'ServiceUnavailable'],
    [new ThrottlerException(), 503, 'SlowDown'],
    [new HttpException('nope', 404), 404, 'NotFound'],
    [new HttpException('gone', 405), 405, 'MethodNotAllowed'],
  ])('maps %p', (e, status, code) => {
    expect(s3ErrorFor(e)).toMatchObject({ status, code });
  });

  it('maps a framework "Failed to decode param" 400 to InvalidURI', () => {
    expect(
      s3ErrorFor(new BadRequestException("Failed to decode param 'a/b%zz'")),
    ).toMatchObject({ status: 400, code: 'InvalidURI' });
  });

  it('maps unknown errors to InternalError without leaking the message', () => {
    expect(s3ErrorFor(new Error('ENOENT: /secret/path/leak'))).toEqual({
      status: 500,
      code: 'InternalError',
      message: 'We encountered an internal error. Please try again.',
    });
  });
});

describe('S3ExceptionFilter', () => {
  it('answers with S3 XML, nosniff and no-store, and never echoes internals', () => {
    const { res, host } = mockHost();
    new S3ExceptionFilter().catch(new Error('boom: /var/data/secret'), host);
    expect(res.statusCode).toBe(500);
    expect(res.body).toContain('<Code>InternalError</Code>');
    expect(res.body).not.toContain('/var/data/secret');
    expect(res.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(res.headers['Cache-Control']).toBe('no-store');
  });

  it('adds Retry-After to SlowDown and 503 disk-full style errors', () => {
    const { res, host } = mockHost();
    new S3ExceptionFilter().catch(new ThrottlerException(), host);
    expect(res.statusCode).toBe(503);
    expect(res.body).toContain('<Code>SlowDown</Code>');
    expect(res.headers['Retry-After']).toBeDefined();
  });

  it('does nothing when the response was already started', () => {
    const { res, host } = mockHost();
    res.headersSent = true;
    new S3ExceptionFilter().catch(new Error('late'), host);
    expect(res.statusCode).toBe(0);
  });

  it('never logs the query string (it holds presigned signatures)', () => {
    const logged: string[] = [];
    const filter = new S3ExceptionFilter();
    (filter as unknown as { logger: { error: (m: string) => void } }).logger = {
      error: (m: string) => logged.push(m),
    };
    const { host } = mockHost();
    filter.catch(new Error('boom'), host);
    const all = logged.join('\n');
    expect(all).not.toContain('SECRETSIG');
    expect(all).not.toContain('X-Amz-Credential');
    expect(all).not.toContain('AKIA');
  });
});
