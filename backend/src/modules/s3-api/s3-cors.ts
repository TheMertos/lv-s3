import type {
  CorsOptions,
  CorsOptionsDelegate,
} from '@nestjs/common/interfaces/external/cors-options.interface';
import type { Request } from 'express';
import type { StorageService } from '../storage/storage.service';
import { parseS3Path } from '../../common/s3-path';

/** Response headers browsers may read from cross-origin object responses. */
export const S3_EXPOSED_HEADERS = [
  'ETag',
  'Content-Length',
  'Content-Range',
  'Accept-Ranges',
  'Content-Type',
  'Last-Modified',
];

/**
 * Per-request CORS policy of the S3 port.
 * - Public-read buckets: GET/HEAD of an object (and the matching preflight) is open to any origin
 *   without credentials, so browsers, pdf.js and video elements on other sites can read public files.
 * - Everything else (writes, private buckets, bucket-level calls): only the configured origins.
 * @param storage - Storage service used to look up the bucket visibility.
 * @param allowedOrigins - Origins from CORS_S3_ORIGIN.
 */
export function s3CorsOptionsDelegate(
  storage: Pick<StorageService, 'isBucketPublicRead' | 'bucketExistsOnDisk'>,
  allowedOrigins: string[],
): CorsOptionsDelegate<Request> {
  const configured: CorsOptions = {
    origin: allowedOrigins,
    exposedHeaders: S3_EXPOSED_HEADERS,
    methods: ['GET', 'PUT', 'POST', 'DELETE', 'HEAD', 'OPTIONS'],
  };
  return (req, callback) => {
    void (async () => {
      try {
        const method = (
          req.method === 'OPTIONS'
            ? String(req.headers['access-control-request-method'] ?? '')
            : req.method
        ).toUpperCase();
        const parsed = parseS3Path(req.path || '/');
        const segments = parsed.bucket
          ? [parsed.bucket, ...(parsed.key === '' ? [] : parsed.key.split('/'))]
          : [];
        if (
          segments.length >= 2 &&
          (method === 'GET' || method === 'HEAD') &&
          (await storage.bucketExistsOnDisk(segments[0])) &&
          (await storage.isBucketPublicRead(segments[0]))
        ) {
          return callback(null, {
            origin: '*',
            methods: ['GET', 'HEAD', 'OPTIONS'],
            exposedHeaders: S3_EXPOSED_HEADERS,
            allowedHeaders: [
              'Range',
              'If-Range',
              'If-Match',
              'If-None-Match',
              'If-Modified-Since',
              'If-Unmodified-Since',
              'Content-Type',
            ],
            maxAge: 86400,
            credentials: false,
          });
        }
      } catch {
        /* fall back to the configured origins */
      }
      callback(null, configured);
    })();
  };
}
