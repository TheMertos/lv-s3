import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import type { Request, Response } from 'express';

export type S3Error = {
  status: number;
  code: string;
  message: string;
  retryAfterSec?: number;
};

const INTERNAL: S3Error = {
  status: 500,
  code: 'InternalError',
  message: 'We encountered an internal error. Please try again.',
};

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Maps any thrown value to the S3 error the SDKs expect. Internals are never copied into the answer. */
export function s3ErrorFor(e: unknown): S3Error {
  if (e instanceof ThrottlerException) {
    return {
      status: 503,
      code: 'SlowDown',
      message: 'Please reduce your request rate.',
      retryAfterSec: 1,
    };
  }
  if (e instanceof HttpException) {
    const status = e.getStatus();
    const text = e.message ?? '';
    if (status === 400 && /Failed to decode param/i.test(text)) {
      return {
        status: 400,
        code: 'InvalidURI',
        message: 'The URI contains an invalid percent-encoding',
      };
    }
    switch (status) {
      case 501:
        return {
          status,
          code: 'NotImplemented',
          message:
            'A header you provided implies functionality that is not implemented (customer-provided encryption keys).',
        };
      case 400:
        return { status, code: 'InvalidRequest', message: 'Bad request' };
      case 403:
        return { status, code: 'AccessDenied', message: 'Access Denied' };
      case 404:
        return { status, code: 'NotFound', message: 'Not Found' };
      case 405:
        return {
          status,
          code: 'MethodNotAllowed',
          message: 'The specified method is not allowed against this resource.',
        };
      case 411:
        return {
          status,
          code: 'MissingContentLength',
          message: 'Length required',
        };
      case 413:
        return {
          status,
          code: 'EntityTooLarge',
          message: 'Your proposed upload exceeds the maximum allowed size',
        };
      case 429:
        return {
          status: 503,
          code: 'SlowDown',
          message: 'Please reduce your request rate.',
          retryAfterSec: 1,
        };
      case 503:
        return {
          status,
          code: 'ServiceUnavailable',
          message: 'Service Unavailable',
          retryAfterSec: 30,
        };
      default:
        return status >= 500
          ? { ...INTERNAL, status }
          : { status, code: 'InvalidRequest', message: 'Bad request' };
    }
  }
  return INTERNAL;
}

/**
 * Last line of defence of the S3 port: every error that escapes the controller or the framework (router
 * decoding, body limits, throttling, bugs) becomes an S3 XML error, never a JSON body or a stack trace.
 */
@Catch()
export class S3ExceptionFilter implements ExceptionFilter {
  private logger = new Logger(S3ExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();
    if (res.headersSent) return;
    const mapped = s3ErrorFor(exception);
    if (mapped.status >= 500 && mapped.status !== 501) {
      // method and path only: the query of a presigned URL carries a signature and a credential
      const path = (req.originalUrl ?? req.url ?? '').split('?')[0];
      this.logger.error(
        `${mapped.code} on ${req.method} ${path}: ${
          exception instanceof Error ? exception.message : String(exception)
        }`,
        exception instanceof Error ? exception.stack : undefined,
      );
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    if (mapped.retryAfterSec !== undefined) {
      res.setHeader('Retry-After', String(mapped.retryAfterSec));
    }
    res
      .status(mapped.status)
      .type('application/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${mapped.code}</Code><Message>${escapeXml(mapped.message)}</Message></Error>`,
      );
  }
}
