import { mapStorageError } from './storage-errors';

/** Errno → S3 error mapping, one place for Put / UploadPart / Copy / Complete. */
const errno = (code: string, message = code): NodeJS.ErrnoException =>
  Object.assign(new Error(message), { code });

describe('mapStorageError', () => {
  it.each([
    ['ENOSPC', 507, 'InternalError'],
    ['EDQUOT', 507, 'InternalError'],
  ])(
    '%s (disk full / quota) is reported as a server-side storage problem, retryable',
    (c, _s, _code) => {
      const m = mapStorageError(errno(c))!;
      expect(m.status).toBe(503);
      expect(m.code).toBe('ServiceUnavailable');
      expect(m.retryAfterSec).toBeGreaterThan(0);
      // S3 has no 507; SDKs retry 503 with backoff and surface a clear message
      expect(m.message).toMatch(/storage/i);
    },
  );

  it('EROFS (read-only file system) is also unavailable, not a 500 with a path', () => {
    const m = mapStorageError(errno('EROFS'))!;
    expect(m.status).toBe(503);
  });

  it.each(['EMFILE', 'ENFILE'])(
    '%s (too many open files) is SlowDown, the client should back off',
    (c) => {
      const m = mapStorageError(errno(c))!;
      expect(m.status).toBe(503);
      expect(m.code).toBe('SlowDown');
    },
  );

  it('ENAMETOOLONG is a client error about the key', () => {
    const m = mapStorageError(errno('ENAMETOOLONG'))!;
    expect(m.status).toBe(400);
    expect(m.code).toBe('KeyTooLongError');
  });

  it('EACCES / EPERM on the data directory is an internal error, never echoed with its path', () => {
    const m = mapStorageError(
      errno(
        'EACCES',
        "EACCES: permission denied, open '/data/storage/secret/path'",
      ),
    )!;
    expect(m.status).toBe(500);
    expect(JSON.stringify(m)).not.toContain('/data/storage');
  });

  it('ENOTDIR / EISDIR (a key that collides with a folder) is a 409 conflict style client error', () => {
    for (const c of ['ENOTDIR', 'EISDIR', 'EEXIST']) {
      const m = mapStorageError(errno(c))!;
      expect(m.status).toBe(409);
      expect(m.code).toBe('InvalidRequest');
    }
  });

  it('returns undefined for errors it does not know, so the caller keeps its own handling', () => {
    expect(mapStorageError(new Error('boom'))).toBeUndefined();
    expect(mapStorageError(errno('EWHATEVER'))).toBeUndefined();
    expect(mapStorageError('string')).toBeUndefined();
    expect(mapStorageError(undefined)).toBeUndefined();
  });

  it('never leaks the original message', () => {
    for (const c of ['ENOSPC', 'EACCES', 'EMFILE', 'ENOTDIR']) {
      const m = mapStorageError(errno(c, `${c}: /var/lib/secret/dir`))!;
      expect(JSON.stringify(m)).not.toContain('/var/lib/secret');
    }
  });
});
