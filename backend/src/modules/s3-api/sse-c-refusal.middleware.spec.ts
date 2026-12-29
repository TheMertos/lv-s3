import { NotImplementedException } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import {
  SseCRefusalMiddleware,
  hasSseCHeaders,
} from './sse-c-refusal.middleware';
import { s3ErrorFor } from './s3-exception.filter';

const req = (headers: Record<string, string>) =>
  ({ headers }) as unknown as Request;

describe('hasSseCHeaders', () => {
  it.each([
    'x-amz-server-side-encryption-customer-algorithm',
    'x-amz-server-side-encryption-customer-key',
    'x-amz-server-side-encryption-customer-key-md5',
    'x-amz-copy-source-server-side-encryption-customer-algorithm',
    'x-amz-copy-source-server-side-encryption-customer-key',
    'x-amz-copy-source-server-side-encryption-customer-key-md5',
  ])('detects %s', (name) => {
    expect(hasSseCHeaders(req({ [name]: 'x' }))).toBe(true);
  });

  it('node lower-cases header names, so detection works for any client casing', () => {
    expect(
      hasSseCHeaders(
        req({ 'x-amz-server-side-encryption-customer-algorithm': 'AES256' }),
      ),
    ).toBe(true);
  });

  it.each([
    ['x-amz-server-side-encryption', 'AES256'],
    ['x-amz-server-side-encryption', 'aws:kms'],
    ['x-amz-server-side-encryption-aws-kms-key-id', 'k'],
    ['x-amz-storage-class', 'STANDARD_IA'],
    [
      'x-amz-meta-server-side-encryption-customer-key',
      'user metadata that merely looks similar',
    ],
    ['content-type', 'text/plain'],
  ])('does not treat %s as SSE-C', (name, value) => {
    expect(hasSseCHeaders(req({ [name]: value }))).toBe(false);
  });
});

describe('SseCRefusalMiddleware', () => {
  const mw = new SseCRefusalMiddleware();
  const run = (headers: Record<string, string>) => {
    const next = jest.fn() as unknown as NextFunction;
    let thrown: unknown;
    try {
      mw.use(req(headers), {} as Response, next);
    } catch (e) {
      thrown = e;
    }
    return { next: next as unknown as jest.Mock, thrown };
  };

  it('passes a normal request on', () => {
    const r = run({ 'content-type': 'text/plain' });
    expect(r.thrown).toBeUndefined();
    expect(r.next).toHaveBeenCalledTimes(1);
  });

  it('passes plain SSE and storage class on (ignored by design)', () => {
    const r = run({
      'x-amz-server-side-encryption': 'aws:kms',
      'x-amz-storage-class': 'GLACIER',
    });
    expect(r.thrown).toBeUndefined();
    expect(r.next).toHaveBeenCalledTimes(1);
  });

  it('refuses SSE-C with a 501 and does not call next', () => {
    const r = run({
      'x-amz-server-side-encryption-customer-algorithm': 'AES256',
    });
    expect(r.thrown).toBeInstanceOf(NotImplementedException);
    expect(r.next).not.toHaveBeenCalled();
  });
});

describe('s3ErrorFor 501', () => {
  it('is NotImplemented with a fixed message, not InternalError', () => {
    const m = s3ErrorFor(
      new NotImplementedException(
        'x-amz-server-side-encryption-customer-key=SECRET',
      ),
    );
    expect(m.status).toBe(501);
    expect(m.code).toBe('NotImplemented');
    expect(m.message).not.toContain('SECRET');
    expect(m.message).toMatch(/customer-provided|not implemented/i);
  });
});
