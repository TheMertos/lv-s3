import { z } from 'zod';
import { Readable } from 'stream';
import { BadRequestException } from '@nestjs/common';
import type { ToolDef } from './tool-registry';
import { ToolError } from './tool-registry';
import { InputError, validateKey } from './validate';
import { fields } from './tools-read';
import type { ToolDeps } from './tools';
import { assertAdminUploadAllowed } from '../../common/upload-validation';
import { chooseStoredContentType } from '../../common/content-type';
import { PreconditionError } from '../storage/storage.service';
import {
  MalwareDetectedError,
  MalwareScanFailedError,
} from '../malware/malware-errors';
import { decryptSecret } from '../../common/crypto-secret';
import { presignUrl } from './presign';

const { bucketIn, keyIn } = fields;

const CANON_B64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Maps what the storage layer can throw to fixed, input-free tool errors. */
function mapStoreError(e: unknown): never {
  if (e instanceof ToolError) throw e;
  if (e instanceof PreconditionError) {
    throw new ToolError(
      'exists',
      'an object with this key already exists; pass overwrite true to replace it',
    );
  }
  if (e instanceof MalwareDetectedError) {
    throw new ToolError(
      'invalid_input',
      'the content was rejected by the malware scan',
    );
  }
  if (e instanceof MalwareScanFailedError) {
    throw new ToolError(
      'conflict',
      'the malware scan is unavailable, try again later',
    );
  }
  if (e instanceof BadRequestException) {
    // the admin upload validator: its text names the detected type, which is not echoed
    throw new ToolError(
      'invalid_input',
      'the content was rejected by the upload validation (empty, unrecognised or executable)',
    );
  }
  throw e;
}

async function requireBucket(d: ToolDeps, bucket: string): Promise<void> {
  if (!(await d.storage.bucketExistsOnDisk(bucket))) {
    throw new ToolError('not_found', 'bucket not found');
  }
}

/** One write path for text and base64: the same validation, content-type choice and publish as the admin upload. */
async function storeBytes(
  d: ToolDeps,
  bucket: string,
  key: string,
  data: Buffer,
  clientType: string | undefined,
  overwrite: boolean,
): Promise<{ size: number; etag: string }> {
  if (data.length === 0)
    throw new ToolError('invalid_input', 'content must not be empty');
  if (data.length > d.cfg.limits.putMaxBytes) {
    throw new ToolError(
      'too_large',
      `content is larger than the MCP put limit of ${d.cfg.limits.putMaxBytes} bytes; use presign_put for large uploads`,
    );
  }
  await requireBucket(d, bucket);
  try {
    assertAdminUploadAllowed(data, clientType);
    const contentType = chooseStoredContentType(
      clientType,
      key,
      data.subarray(0, 4096),
    );
    const r = await d.storage.putObjectFromStream(
      bucket,
      key,
      Readable.from(data),
      d.cfg.limits.putMaxBytes,
      { contentType },
      { preconditions: overwrite ? undefined : { ifNoneMatchAny: true } },
    );
    return { size: r.size, etag: r.etag };
  } catch (e) {
    mapStoreError(e);
  }
}

const contentTypeIn = z
  .string()
  .max(127)
  .regex(/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/)
  .optional();

export function writeTools(d: ToolDeps): ToolDef[] {
  const L = d.cfg.limits;

  async function accountForPresign(accessKey: string, bucket: string) {
    const refuse = (): never => {
      // one message for unknown, disabled and out-of-scope: the tool is not an oracle for which keys exist
      throw new ToolError(
        'invalid_input',
        'this service account cannot be used for that bucket',
      );
    };
    const row = await d.accountRepo.findOne({ where: { accessKey } });
    if (!row || row.disabled) return refuse();
    const allowed = row.allowedBuckets
      ? (JSON.parse(row.allowedBuckets) as string[])
      : null;
    if (allowed !== null && !allowed.includes(bucket)) return refuse();
    const secret = decryptSecret(d.masterKey, row.secretEncrypted);
    return { accessKey: row.accessKey, secret };
  }

  return [
    {
      name: 'bucket_create',
      klass: 'write',
      mutating: true,
      description:
        'Creates a PRIVATE bucket. There is no option to make it public; that needs the approval pair bucket_set_public_prepare / _execute.',
      input: z
        .object({ bucket: bucketIn, encryptAtRest: z.boolean().optional() })
        .strict(),
      handler: async (c, a) => {
        c.audit({ bucket: a.bucket });
        if (await d.storage.bucketExistsOnDisk(a.bucket)) {
          throw new ToolError('exists', 'bucket already exists');
        }
        await d.buckets.createBucket(a.bucket, {
          encryptAtRest: a.encryptAtRest === true,
        });
        return {
          name: a.bucket,
          publicRead: false,
          encryptAtRest: a.encryptAtRest === true,
        };
      },
    },
    {
      name: 'object_put_text',
      klass: 'write',
      mutating: true,
      description: `Stores UTF-8 text as an object, at most ${L.putMaxBytes} bytes. Refuses to replace an existing object unless overwrite is true. Larger content: presign_put.`,
      input: z
        .object({
          bucket: bucketIn,
          key: keyIn,
          text: z
            .string()
            .min(1)
            .max(L.putMaxBytes * 4),
          contentType: contentTypeIn,
          overwrite: z.boolean().optional(),
        })
        .strict(),
      handler: async (c, a) => {
        c.audit({ bucket: a.bucket });
        const data = Buffer.from(a.text, 'utf8');
        const r = await storeBytes(
          d,
          a.bucket,
          a.key,
          data,
          a.contentType ?? 'text/plain',
          a.overwrite === true,
        );
        return { bucket: a.bucket, key: a.key, size: r.size, etag: r.etag };
      },
    },
    {
      name: 'object_put_base64',
      klass: 'write',
      mutating: true,
      description: `Stores a small binary given as canonical base64, at most ${L.putMaxBytes} decoded bytes. The same executable and content checks as the admin console upload apply. Larger content: presign_put.`,
      input: z
        .object({
          bucket: bucketIn,
          key: keyIn,
          base64: z
            .string()
            .min(4)
            .max(Math.ceil((L.putMaxBytes * 4) / 3) + 8),
          contentType: contentTypeIn,
          overwrite: z.boolean().optional(),
        })
        .strict(),
      handler: async (c, a) => {
        c.audit({ bucket: a.bucket });
        if (!CANON_B64.test(a.base64))
          throw new ToolError(
            'invalid_input',
            'base64 is not canonical (no whitespace, correct padding)',
          );
        const data = Buffer.from(a.base64, 'base64');
        const r = await storeBytes(
          d,
          a.bucket,
          a.key,
          data,
          a.contentType,
          a.overwrite === true,
        );
        return { bucket: a.bucket, key: a.key, size: r.size, etag: r.etag };
      },
    },
    {
      name: 'object_copy',
      klass: 'write',
      mutating: true,
      description:
        'Copies one object server-side (also into or out of a sealed bucket). The source is kept. Refuses to replace the destination unless overwrite is true.',
      input: z
        .object({
          sourceBucket: bucketIn,
          sourceKey: keyIn,
          destBucket: bucketIn,
          destKey: keyIn,
          overwrite: z.boolean().optional(),
        })
        .strict(),
      handler: async (c, a) => {
        c.audit({ bucket: a.destBucket });
        if (a.sourceBucket === a.destBucket && a.sourceKey === a.destKey) {
          throw new ToolError(
            'invalid_input',
            'source and destination are the same object',
          );
        }
        await requireBucket(d, a.sourceBucket);
        await requireBucket(d, a.destBucket);
        let info: { size: number };
        try {
          info = await d.storage.getObjectInfo(a.sourceBucket, a.sourceKey);
        } catch {
          throw new ToolError('not_found', 'source object not found');
        }
        try {
          const meta = await d.storage.readObjectMeta(
            a.sourceBucket,
            a.sourceKey,
          );
          const r = await d.storage.copyObject(
            a.sourceBucket,
            a.sourceKey,
            a.destBucket,
            a.destKey,
            {
              meta,
              maxBytes: info.size,
              preconditions:
                a.overwrite === true ? undefined : { ifNoneMatchAny: true },
            },
          );
          return {
            bucket: a.destBucket,
            key: a.destKey,
            size: r.size,
            etag: r.etag,
          };
        } catch (e) {
          mapStoreError(e);
        }
      },
    },
    {
      name: 'bucket_set_private',
      klass: 'write',
      mutating: true,
      description:
        'Makes a bucket private. Reducing exposure is a single step.',
      input: z.object({ bucket: bucketIn }).strict(),
      handler: async (c, a) => {
        c.audit({ bucket: a.bucket });
        await requireBucket(d, a.bucket);
        await d.buckets.setVisibility(a.bucket, false);
        return { name: a.bucket, publicRead: false };
      },
    },
    {
      name: 'bucket_set_inline_off',
      klass: 'write',
      mutating: true,
      description:
        'Turns inline display of HTML/SVG/XML off for a bucket (they are served as downloads again). Reducing exposure is a single step.',
      input: z.object({ bucket: bucketIn }).strict(),
      handler: async (c, a) => {
        c.audit({ bucket: a.bucket });
        await requireBucket(d, a.bucket);
        await d.buckets.setAllowActiveContentInline(a.bucket, false);
        return { name: a.bucket, allowActiveContentInline: false };
      },
    },
    ...(['get', 'put'] as const).map(
      (verb): ToolDef => ({
        name: `presign_${verb}`,
        klass: 'write',
        mutating: true,
        description:
          verb === 'get'
            ? `Signs a download link for one object with an existing service account, valid for at most ${L.presignMaxSec} seconds. The secret key is never returned.`
            : `Signs an upload link for one object with an existing service account, valid for at most ${L.presignMaxSec} seconds. Use it for content larger than the MCP put limit; the bytes never pass through MCP.`,
        input: z
          .object({
            accessKey: z
              .string()
              .min(4)
              .max(64)
              .regex(/^[A-Za-z0-9]+$/),
            bucket: bucketIn,
            key: keyIn,
            expiresSec: z.number().int().min(1).max(86400),
          })
          .strict(),
        handler: async (c, a) => {
          c.audit({ bucket: a.bucket });
          if (a.expiresSec > L.presignMaxSec) {
            throw new ToolError(
              'invalid_input',
              `expiresSec must be at most ${L.presignMaxSec}`,
            );
          }
          if (!d.cfg.publicS3Url) {
            throw new ToolError(
              'not_supported',
              'MCP_PUBLIC_S3_URL is not configured',
            );
          }
          const acct = await accountForPresign(a.accessKey, a.bucket);
          const url = presignUrl({
            method: verb === 'get' ? 'GET' : 'PUT',
            origin: d.cfg.publicS3Url,
            bucket: a.bucket,
            key: a.key,
            accessKey: acct.accessKey,
            secretKey: acct.secret,
            expiresSec: a.expiresSec,
            now: new Date(d.clock()),
          });
          return {
            method: verb === 'get' ? 'GET' : 'PUT',
            url,
            expiresSec: a.expiresSec,
            bucket: a.bucket,
            key: a.key,
          };
        },
      }),
    ),
  ];
}

export { InputError, validateKey };
