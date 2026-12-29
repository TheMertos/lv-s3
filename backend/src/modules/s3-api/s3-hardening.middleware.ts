import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/**
 * Headers every S3 answer carries, regardless of which handler produces it:
 *  - `X-Content-Type-Options: nosniff`, so a browser never reinterprets a body as another type;
 *  - `Cache-Control: no-store` for responses that are not an object body (errors, listings, multipart XML).
 *
 * Object GET/HEAD set their own `Cache-Control` (the stored value or the default) and are therefore not given
 * `no-store` here: the controller overrides it when it serves an object (see object serving).
 */
@Injectable()
export class S3HardeningMiddleware implements NestMiddleware {
  use(_req: Request, res: Response, next: NextFunction): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // default for everything; an object response replaces it with its own value before headers are sent
    res.setHeader('Cache-Control', 'no-store');
    next();
  }
}
