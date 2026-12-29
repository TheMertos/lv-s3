import {
  Injectable,
  NestMiddleware,
  NotImplementedException,
} from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/**
 * Server-side encryption with CUSTOMER-provided keys (SSE-C) cannot be honoured: the client believes its own key
 * protects the object, so the request must be refused instead of being stored (or read) without that protection.
 * The destination headers and the copy-source variants are both covered.
 *
 * Plain `x-amz-server-side-encryption` (AES256, aws:kms) and `x-amz-storage-class` are NOT refused: default SDK
 * settings send them, encryption is the per-bucket `encryptAtRest` flag, and the values are ignored without echo.
 */
const SSE_C_PREFIXES = [
  'x-amz-server-side-encryption-customer-',
  'x-amz-copy-source-server-side-encryption-customer-',
];

/** Node lower-cases incoming header names. Only real header names count: `x-amz-meta-...` user metadata never matches. */
export function hasSseCHeaders(req: Request): boolean {
  return Object.keys(req.headers).some((name) =>
    SSE_C_PREFIXES.some((p) => name.startsWith(p)),
  );
}

/** Runs AFTER authentication, so an anonymous caller learns nothing about this feature. */
@Injectable()
export class SseCRefusalMiddleware implements NestMiddleware {
  use(req: Request, _res: Response, next: NextFunction): void {
    if (hasSseCHeaders(req)) {
      // the message is never copied into the answer (the filter maps 501 to a fixed text)
      throw new NotImplementedException('SSE-C');
    }
    next();
  }
}
