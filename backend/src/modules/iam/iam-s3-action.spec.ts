import { mapS3RequestToIam } from './iam-s3-action';

describe('mapS3RequestToIam', () => {
  it('returns null for ListBuckets (GET / with no bucket)', () => {
    expect(mapS3RequestToIam({ method: 'GET', query: {} })).toBeNull();
  });

  it('maps GET/HEAD object to GetObject', () => {
    expect(
      mapS3RequestToIam({
        method: 'GET',
        bucket: 'photos',
        key: 'a.jpg',
        query: {},
      }),
    ).toEqual({ action: 's3:GetObject', bucket: 'photos', key: 'a.jpg' });

    expect(
      mapS3RequestToIam({
        method: 'HEAD',
        bucket: 'photos',
        key: 'a.jpg',
        query: {},
      }),
    ).toEqual({ action: 's3:GetObject', bucket: 'photos', key: 'a.jpg' });
  });

  it('maps PUT object (no uploadId) to PutObject', () => {
    expect(
      mapS3RequestToIam({
        method: 'PUT',
        bucket: 'photos',
        key: 'a.jpg',
        query: {},
      }),
    ).toEqual({ action: 's3:PutObject', bucket: 'photos', key: 'a.jpg' });
  });

  it('maps DELETE object to DeleteObject', () => {
    expect(
      mapS3RequestToIam({
        method: 'DELETE',
        bucket: 'photos',
        key: 'a.jpg',
        query: {},
      }),
    ).toEqual({ action: 's3:DeleteObject', bucket: 'photos', key: 'a.jpg' });
  });

  it('maps ListObjectsV2 to ListBucket', () => {
    expect(
      mapS3RequestToIam({
        method: 'GET',
        bucket: 'photos',
        query: { 'list-type': '2' },
      }),
    ).toEqual({ action: 's3:ListBucket', bucket: 'photos' });
  });

  it('maps CreateBucket to PutObject without key', () => {
    expect(
      mapS3RequestToIam({
        method: 'PUT',
        bucket: 'photos',
        query: {},
      }),
    ).toEqual({ action: 's3:PutObject', bucket: 'photos' });
  });

  it('maps DeleteBucket to DeleteObject without key', () => {
    expect(
      mapS3RequestToIam({
        method: 'DELETE',
        bucket: 'photos',
        query: {},
      }),
    ).toEqual({ action: 's3:DeleteObject', bucket: 'photos' });
  });

  it('maps HeadBucket to ListBucket', () => {
    expect(
      mapS3RequestToIam({
        method: 'HEAD',
        bucket: 'photos',
        query: {},
      }),
    ).toEqual({ action: 's3:ListBucket', bucket: 'photos' });
  });

  it('maps ListMultipartUploads (GET /bucket?uploads) to ListBucket, keeping POST ?uploads on PutObject', () => {
    expect(
      mapS3RequestToIam({
        method: 'GET',
        bucket: 'photos',
        query: { uploads: '', prefix: 'a/' },
      }),
    ).toEqual({ action: 's3:ListBucket', bucket: 'photos' });
    expect(
      mapS3RequestToIam({
        method: 'POST',
        bucket: 'photos',
        key: 'big.bin',
        query: { uploads: '' },
      }),
    ).toEqual({ action: 's3:PutObject', bucket: 'photos', key: 'big.bin' });
  });

  it('maps multipart initiate / part / complete to PutObject', () => {
    expect(
      mapS3RequestToIam({
        method: 'POST',
        bucket: 'photos',
        key: 'big.bin',
        query: { uploads: '' },
      }),
    ).toEqual({ action: 's3:PutObject', bucket: 'photos', key: 'big.bin' });

    expect(
      mapS3RequestToIam({
        method: 'PUT',
        bucket: 'photos',
        key: 'big.bin',
        query: { uploadId: 'u1', partNumber: '1' },
      }),
    ).toEqual({ action: 's3:PutObject', bucket: 'photos', key: 'big.bin' });

    expect(
      mapS3RequestToIam({
        method: 'POST',
        bucket: 'photos',
        key: 'big.bin',
        query: { uploadId: 'u1' },
      }),
    ).toEqual({ action: 's3:PutObject', bucket: 'photos', key: 'big.bin' });
  });

  it('maps AbortMultipartUpload to DeleteObject', () => {
    expect(
      mapS3RequestToIam({
        method: 'DELETE',
        bucket: 'photos',
        key: 'big.bin',
        query: { uploadId: 'u1' },
      }),
    ).toEqual({ action: 's3:DeleteObject', bucket: 'photos', key: 'big.bin' });
  });

  describe('bucket-level requests are never unauthorised by omission (0.3.0 serves them)', () => {
    it('maps a ListObjects v1 request (GET /bucket without list-type) to ListBucket', () => {
      expect(
        mapS3RequestToIam({ method: 'GET', bucket: 'b', query: {} }),
      ).toEqual({ action: 's3:ListBucket', bucket: 'b' });
      expect(
        mapS3RequestToIam({
          method: 'GET',
          bucket: 'b',
          query: { marker: 'x', prefix: 'p/' },
        }),
      ).toEqual({ action: 's3:ListBucket', bucket: 'b' });
    });

    it('maps GetBucketLocation (?location) to ListBucket', () => {
      expect(
        mapS3RequestToIam({
          method: 'GET',
          bucket: 'b',
          query: { location: '' },
        }),
      ).toEqual({ action: 's3:ListBucket', bucket: 'b' });
    });

    it('DeleteObjects (POST ?delete) is NOT decided by the middleware: every key is authorised in the handler', () => {
      // Real S3 evaluates s3:DeleteObject per key. A principal allowed to delete only team-a/* has no
      // permission on the bucket resource itself and must still be able to run a bulk delete for its keys.
      expect(
        mapS3RequestToIam({
          method: 'POST',
          bucket: 'b',
          query: { delete: '' },
        }),
      ).toBeNull();
    });

    it('maps a bucket sub-resource such as ?acl or ?policy to ListBucket so a restricted account cannot probe other buckets', () => {
      for (const sub of [
        'acl',
        'policy',
        'versioning',
        'tagging',
        'cors',
        'lifecycle',
      ]) {
        expect(
          mapS3RequestToIam({
            method: 'GET',
            bucket: 'b',
            query: { [sub]: '' },
          }),
        ).toEqual({ action: 's3:ListBucket', bucket: 'b' });
      }
    });

    it('maps any other unknown bucket-level method to a deny-by-default action instead of null', () => {
      const mapped = mapS3RequestToIam({
        method: 'PATCH',
        bucket: 'b',
        query: {},
      });
      expect(mapped).not.toBeNull();
    });
  });
});
