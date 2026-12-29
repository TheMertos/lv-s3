import { z } from 'zod';
import { createHash, randomBytes } from 'crypto';
import type { ToolDef, CallContext } from './tool-registry';
import { ToolError } from './tool-registry';
import { ApprovalError } from './approval.service';
import { escapeForDisplay, safeText } from './validate';
import { fields } from './tools-read';
import { enumerateBounded, exampleKeys } from './tool-helpers';
import type { ToolDeps } from './tools';
import { encryptSecret } from '../../common/crypto-secret';

const { bucketIn, keyIn, prefixIn } = fields;
const approvalIdIn = z.string().min(1).max(256);
const accessKeyIn = z
  .string()
  .min(4)
  .max(64)
  .regex(/^[A-Za-z0-9]+$/);
const labelIn = z
  .string()
  .min(1)
  .max(255)
  .transform((v, ctx) => {
    try {
      return safeText(v, { max: 255 });
    } catch {
      ctx.addIssue({ code: 'custom', message: 'label' });
      return z.NEVER;
    }
  });
const scopeIn = z.array(bucketIn).min(1).max(50);

type Prepared = {
  /** What the human is shown and what is compared again at execute time. */
  summary: Record<string, unknown>;
  humanSummary: string;
};

type Gated<I> = {
  action: string;
  /** Fields that identify the action (everything except the approval id). */
  input: z.ZodObject<z.ZodRawShape>;
  describePrepare: string;
  describeExecute: string;
  /**
   * What the approval is bound to (hashed with the tool name and the token). PURE: derived from the request fields
   * only, never from live state, so `execute` can check the approval before it touches anything.
   */
  payload: (args: I) => Record<string, unknown>;
  /** Read-only: validates the request against live state and computes the summary. */
  prepare: (ctx: CallContext, args: I) => Promise<Prepared>;
  /** Performs the effect. Called only after the approval was consumed and the live summary matched. */
  run: (
    ctx: CallContext,
    args: I,
    summary: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
};

function stableSummary(v: unknown): string {
  return JSON.stringify(v, (_k, val: unknown) =>
    val && typeof val === 'object' && !Array.isArray(val)
      ? Object.fromEntries(
          Object.entries(val as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : 1,
          ),
        )
      : val,
  );
}

function mapApproval(e: unknown): never {
  if (e instanceof ApprovalError) {
    throw new ToolError(e.code, approvalMessage(e.code));
  }
  throw e;
}

function approvalMessage(code: string): string {
  switch (code) {
    case 'approval_expired':
      return 'the approval has expired; prepare again and show the new summary to a human';
    case 'approval_mismatch':
      return 'the request differs from what was approved';
    case 'too_many_pending':
      return 'too many pending approvals for this token; wait for them to expire';
    default:
      return 'the approval is not valid for this request';
  }
}

/**
 * Builds the `<action>_prepare` / `<action>_execute` pair. The contract is written ONCE, so no action can forget a step:
 * prepare changes nothing; execute recomputes the live summary, consumes the approval (token, payload, expiry, single
 * use), compares the summaries and only then acts. The approval is consumed BEFORE the state comparison and before the
 * effect, so a state change burns it (the agent must prepare again and a human sees the new numbers) and a crash can
 * never leave a replayable approval behind.
 */
function pair<I extends Record<string, unknown>>(
  d: ToolDeps,
  g: Gated<I>,
): ToolDef[] {
  const prepareTool: ToolDef = {
    name: `${g.action}_prepare`,
    klass: 'admin',
    mutating: true,
    description: g.describePrepare,
    input: g.input.strict() as unknown as z.ZodType<I>,
    handler: async (ctx, args) => {
      const p = await g.prepare(ctx, args);
      let created;
      try {
        created = await d.approvals.create(
          ctx.tokenId,
          { tool: g.action, ...g.payload(args as unknown as I) },
          p.summary,
        );
      } catch (e) {
        mapApproval(e);
      }
      return {
        approvalId: created.id,
        expiresAt: created.expiresAt,
        summary: p.summary,
        humanSummary: p.humanSummary,
        next: `Show humanSummary to a human. Only after an explicit yes, call ${g.action}_execute with the same fields and approvalId.`,
      };
    },
  };
  const executeTool: ToolDef = {
    name: `${g.action}_execute`,
    klass: 'admin',
    mutating: true,
    description: g.describeExecute,
    input: g.input
      .extend({ approvalId: approvalIdIn })
      .strict() as unknown as z.ZodType<I & { approvalId: string }>,
    handler: async (ctx, raw) => {
      const { approvalId, ...args } = raw as I & { approvalId: string };
      // 1. the approval first: a caller without a valid one learns nothing about the live state
      let approved;
      try {
        approved = await d.approvals.consume(ctx.tokenId, approvalId, {
          tool: g.action,
          ...g.payload(args as unknown as I),
        });
      } catch (e) {
        mapApproval(e);
      }
      // 2. the live state, which must still be what the human was shown
      let live: Prepared;
      try {
        live = await g.prepare(ctx, args as unknown as I);
      } catch (e) {
        if (e instanceof ToolError && e.code !== 'not_found') {
          // the situation changed so that the action is no longer possible (for example the bucket is not empty now)
          throw new ToolError(
            'state_changed',
            'the state changed since the approval was created; prepare again and show the new summary to a human',
          );
        }
        throw e;
      }
      if (stableSummary(approved.summary) !== stableSummary(live.summary)) {
        throw new ToolError(
          'state_changed',
          'the state changed since the approval was created; prepare again and show the new summary to a human',
        );
      }
      return g.run(ctx, args as unknown as I, live.summary);
    },
  };
  return [prepareTool, executeTool];
}

async function recordEffect(
  d: ToolDeps,
  ctx: CallContext,
  action: string,
  resourceType: string,
  resourceId: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  // Same action names as the admin controllers, so a filter on BUCKET_DELETE finds an MCP deletion too.
  await d.audit.record({
    action,
    actorType: 'mcp',
    actorName: ctx.tokenId,
    resourceType,
    resourceId,
    metadata: { ...metadata, via: 'mcp', requestId: ctx.requestId },
  });
}

async function requireBucket(d: ToolDeps, bucket: string): Promise<void> {
  if (!(await d.storage.bucketExistsOnDisk(bucket))) {
    throw new ToolError('not_found', 'bucket not found');
  }
}

async function accountByKey(d: ToolDeps, accessKey: string) {
  const row = (await d.accounts.list()).find((a) => a.accessKey === accessKey);
  if (!row) throw new ToolError('not_found', 'service account not found');
  return row;
}

/** Seals a secret into a one-time claim; the claim id (returned once) is not stored, only its hash. */
async function sealClaim(
  d: ToolDeps,
  tokenId: string,
  accessKey: string,
  secretKey: string,
): Promise<{ id: string; redeemPath: string; expiresAt: number }> {
  const id = randomBytes(32).toString('base64url');
  const expiresAt = d.clock() + d.cfg.limits.claimTtlSec * 1000;
  await d.claims.insert({
    idHash: createHash('sha256').update(id, 'utf8').digest('hex'),
    accessKey,
    ciphertext: encryptSecret(d.masterKey, secretKey),
    createdBy: tokenId,
    expiresAt,
  });
  return { id, redeemPath: `/service-accounts/claims/${id}/redeem`, expiresAt };
}

export function gatedTools(d: ToolDeps): ToolDef[] {
  const L = d.cfg.limits;

  const bucketDelete: Gated<{ bucket: string }> = {
    action: 'bucket_delete',
    input: z.object({ bucket: bucketIn }),
    describePrepare:
      'STEP 1 of 2. Changes nothing. Checks that the bucket exists and is empty and returns a single-use approval id (5 minutes) with a summary. Show the summary to a human before calling bucket_delete_execute. A bucket that still holds objects cannot be deleted: delete the objects first, each with its own approval.',
    describeExecute:
      'STEP 2 of 2. Deletes the bucket that was approved. Fails if the approval is invalid, expired, used, or the state changed.',
    payload: (a) => ({ bucket: a.bucket, action: 'delete' }),
    prepare: async (ctx, a) => {
      ctx.audit({ bucket: a.bucket });
      await requireBucket(d, a.bucket);
      const found = await enumerateBounded(d.storage, a.bucket, '', 1);
      if (found.keys.length > 0) {
        throw new ToolError(
          'conflict',
          'the bucket is not empty; delete its objects first (object_delete_prepare), each with its own approval',
        );
      }
      const v = await d.storage.getBucketVisibility(a.bucket);
      return {
        summary: {
          bucket: a.bucket,
          objects: 0,
          bytes: 0,
          publicRead: v.publicRead,
          encryptAtRest: v.encryptAtRest,
        },
        humanSummary: `Delete the EMPTY bucket "${escapeForDisplay(a.bucket)}"${v.publicRead ? ' (currently public)' : ''}. The bucket name becomes free. This cannot be undone.`,
      };
    },
    run: async (ctx, a) => {
      await d.buckets.deleteBucket(a.bucket);
      await recordEffect(d, ctx, 'BUCKET_DELETE', 'bucket', a.bucket);
      return { deleted: true, bucket: a.bucket };
    },
  };

  const objectDelete: Gated<{ bucket: string; key?: string; prefix?: string }> =
    {
      action: 'object_delete',
      input: z.object({
        bucket: bucketIn,
        key: keyIn.optional(),
        prefix: prefixIn.optional(),
      }),
      describePrepare: `STEP 1 of 2. Changes nothing. Give exactly one of key (one object) or prefix (everything under it, at most ${L.maxDeleteObjects} objects; an empty prefix is refused). Returns an approval id and the server-computed number of objects and bytes plus example keys. Show it to a human before calling object_delete_execute.`,
      describeExecute:
        'STEP 2 of 2. Deletes the objects that were approved. Fails if the approval is invalid, expired, used, or the set of objects changed (count or total size).',
      payload: (a) => ({
        bucket: a.bucket,
        key: a.key,
        prefix: a.prefix,
        action: 'delete',
      }),
      prepare: async (ctx, a) => {
        ctx.audit({ bucket: a.bucket });
        const hasKey = a.key !== undefined;
        const hasPrefix = a.prefix !== undefined;
        if (hasKey === hasPrefix) {
          throw new ToolError(
            'invalid_input',
            'give exactly one of key or prefix',
          );
        }
        if (hasPrefix && a.prefix === '') {
          throw new ToolError(
            'invalid_input',
            'an empty prefix would delete the whole bucket; give a non-empty prefix',
          );
        }
        await requireBucket(d, a.bucket);
        let keys: { key: string; size: number }[];
        if (hasKey) {
          try {
            const info = await d.storage.getObjectInfo(a.bucket, a.key!);
            keys = [{ key: a.key!, size: info.size }];
          } catch {
            throw new ToolError('not_found', 'object not found');
          }
        } else {
          const found = await enumerateBounded(
            d.storage,
            a.bucket,
            a.prefix!,
            L.maxDeleteObjects,
          );
          if (found.exceeded) {
            throw new ToolError(
              'too_many_objects',
              `more than ${L.maxDeleteObjects} objects match; narrow the prefix`,
            );
          }
          if (found.keys.length === 0)
            throw new ToolError('not_found', 'no object matches');
          keys = found.keys;
        }
        const bytes = keys.reduce((n, k) => n + k.size, 0);
        const examples = exampleKeys(keys, 20);
        const scope = hasKey
          ? `the object "${escapeForDisplay(a.key!)}"`
          : `${keys.length} object(s) under the prefix "${escapeForDisplay(a.prefix!)}"`;
        return {
          summary: {
            bucket: a.bucket,
            key: a.key,
            prefix: a.prefix,
            objects: keys.length,
            bytes,
            examples,
          },
          humanSummary: `Permanently delete ${scope} in bucket "${escapeForDisplay(a.bucket)}": ${keys.length} object(s), ${bytes} bytes. Examples: ${examples.slice(0, 5).join(', ')}. This cannot be undone.`,
        };
      },
      run: async (ctx, a, summary) => {
        let deleted = 0;
        if (a.key !== undefined) {
          await d.buckets.deleteObjectKey(a.bucket, a.key);
          deleted = 1;
        } else {
          const found = await enumerateBounded(
            d.storage,
            a.bucket,
            a.prefix!,
            L.maxDeleteObjects,
          );
          for (const k of found.keys) {
            await d.buckets.deleteObjectKey(a.bucket, k.key);
            deleted++;
          }
        }
        await recordEffect(
          d,
          ctx,
          'OBJECT_DELETE',
          'object',
          `${a.bucket}/${a.key ?? a.prefix}`,
          { deleted, bytes: summary.bytes },
        );
        return { deleted, bytes: summary.bytes };
      },
    };

  const setPublic: Gated<{ bucket: string }> = {
    action: 'bucket_set_public',
    input: z.object({ bucket: bucketIn }),
    describePrepare:
      'STEP 1 of 2. Changes nothing. Returns an approval id and a summary of what would become readable by ANYONE on the internet without authentication (object count, an example URL). Show it to a human before calling bucket_set_public_execute.',
    describeExecute:
      'STEP 2 of 2. Makes the approved bucket publicly readable. Fails if the approval is invalid, expired, used, or the bucket content changed since step 1.',
    payload: (a) => ({
      bucket: a.bucket,
      visibility: 'public',
      action: 'set_public',
    }),
    prepare: async (ctx, a) => {
      ctx.audit({ bucket: a.bucket });
      await requireBucket(d, a.bucket);
      const v = await d.storage.getBucketVisibility(a.bucket);
      if (v.encryptAtRest) {
        throw new ToolError(
          'invalid_input',
          'an encrypt-at-rest bucket cannot be made public',
        );
      }
      if (v.publicRead)
        throw new ToolError('conflict', 'the bucket is already public');
      const found = await enumerateBounded(
        d.storage,
        a.bucket,
        '',
        L.maxDeleteObjects,
      );
      const first = found.keys[0]?.key ?? 'example.txt';
      const origin = d.cfg.publicS3Url ?? '<public S3 endpoint>';
      const exampleUrl = `${origin}/${a.bucket}/${first.split('/').map(encodeURIComponent).join('/')}`;
      return {
        summary: {
          bucket: a.bucket,
          objects: found.keys.length,
          bytes: found.totalBytes,
          listingComplete: !found.exceeded,
          currentlyPublic: false,
          exampleUrl,
        },
        humanSummary: `Make bucket "${escapeForDisplay(a.bucket)}" world-readable: all ${found.keys.length}${found.exceeded ? '+' : ''} object(s) in it (${found.totalBytes} bytes) and every object added later can be downloaded by anyone on the internet without authentication, for example ${escapeForDisplay(exampleUrl, 300)}. Anonymous listing, writing and deleting stay disabled.`,
      };
    },
    run: async (ctx, a) => {
      await d.buckets.setVisibility(a.bucket, true);
      await recordEffect(d, ctx, 'BUCKET_VISIBILITY', 'bucket', a.bucket, {
        publicRead: true,
      });
      return { name: a.bucket, publicRead: true };
    },
  };

  const inlineOn: Gated<{ bucket: string }> = {
    action: 'bucket_set_inline_on',
    input: z.object({ bucket: bucketIn }),
    describePrepare:
      "STEP 1 of 2. Changes nothing. Returns an approval id and a summary: with inline display on, HTML, SVG and XML objects of the bucket run as active content in visitors' browsers on the bucket origin instead of downloading. Show it to a human before calling bucket_set_inline_on_execute.",
    describeExecute:
      'STEP 2 of 2. Turns inline display of active content on for the approved bucket.',
    payload: (a) => ({ bucket: a.bucket, action: 'inline_on' }),
    prepare: async (ctx, a) => {
      ctx.audit({ bucket: a.bucket });
      await requireBucket(d, a.bucket);
      const v = await d.storage.getBucketVisibility(a.bucket);
      if (v.allowActiveContentInline)
        throw new ToolError('conflict', 'inline display is already on');
      return {
        summary: {
          bucket: a.bucket,
          publicRead: v.publicRead,
          allowActiveContentInline: false,
        },
        humanSummary: `Show HTML, SVG and XML objects of bucket "${escapeForDisplay(a.bucket)}" inline: they will execute as active content (scripts) in the browser of anyone who opens them${v.publicRead ? ', and the bucket is public' : ''}. Only do this for a bucket served from an origin without cookies or credentials.`,
      };
    },
    run: async (ctx, a) => {
      await d.buckets.setAllowActiveContentInline(a.bucket, true);
      await recordEffect(d, ctx, 'BUCKET_ACTIVE_CONTENT', 'bucket', a.bucket, {
        allowActiveContentInline: true,
      });
      return { name: a.bucket, allowActiveContentInline: true };
    },
  };

  const saCreate: Gated<{ label: string; allowedBuckets: string[] }> = {
    action: 'service_account_create',
    input: z.object({ label: labelIn, allowedBuckets: scopeIn }),
    describePrepare:
      'STEP 1 of 2. Changes nothing. A scope (at least one existing bucket) is required. Returns an approval id and the label and scope that would be created. Show it to a human before calling service_account_create_execute. The secret key is NEVER returned by MCP: execute returns a one-time claim that a human redeems on the admin API.',
    describeExecute:
      'STEP 2 of 2. Creates the service account. Returns the access key id and a claim reference; the secret key stays sealed in the claim until a human redeems it with an admin login.',
    payload: (a) => ({
      label: a.label,
      allowedBuckets: [...new Set(a.allowedBuckets)].sort(),
      action: 'create',
    }),
    prepare: async (_ctx, a) => {
      const scope = [...new Set(a.allowedBuckets)].sort();
      for (const b of scope) await requireBucket(d, b);
      return {
        summary: { label: a.label, allowedBuckets: scope },
        humanSummary: `Create an S3 service account labelled "${escapeForDisplay(a.label)}" with access to ${scope.map((b) => `"${escapeForDisplay(b)}"`).join(', ')} only. Its secret key will be handed to a human through a one-time claim, not to the agent.`,
      };
    },
    run: async (ctx, a) => {
      const scope = [...new Set(a.allowedBuckets)].sort();
      const created = await d.accounts.create(a.label, scope);
      const claim = await sealClaim(
        d,
        ctx.tokenId,
        created.accessKey,
        created.secretKey,
      );
      await recordEffect(
        d,
        ctx,
        'SERVICE_ACCOUNT_CREATE',
        'service_account',
        created.accessKey,
        { label: created.label },
      );
      return {
        accessKey: created.accessKey,
        label: created.label,
        allowedBuckets: created.allowedBuckets,
        claim,
      };
    },
  };

  const saDelete: Gated<{ accessKey: string }> = {
    action: 'service_account_delete',
    input: z.object({ accessKey: accessKeyIn }),
    describePrepare:
      'STEP 1 of 2. Changes nothing. Returns an approval id and what would be deleted (label, scope, number of attached policies). Show it to a human before calling service_account_delete_execute. Every client using this key loses access immediately.',
    describeExecute:
      'STEP 2 of 2. Deletes the approved service account and its policy attachments.',
    payload: (a) => ({ accessKey: a.accessKey, action: 'delete' }),
    prepare: async (_ctx, a) => {
      const row = await accountByKey(d, a.accessKey);
      const policies = (await d.iam.listForServiceAccount(row.id)).length;
      return {
        summary: {
          accessKey: a.accessKey,
          label: row.label,
          allowedBuckets: row.allowedBuckets,
          disabled: row.disabled,
          policies,
        },
        humanSummary: `Delete the service account ${a.accessKey} ("${escapeForDisplay(row.label ?? '')}", scope ${row.allowedBuckets ? row.allowedBuckets.map((b) => escapeForDisplay(b)).join(', ') : 'ALL buckets'}, ${policies} attached polic${policies === 1 ? 'y' : 'ies'}). Every client using this key stops working immediately. This cannot be undone.`,
      };
    },
    run: async (ctx, a) => {
      const row = await accountByKey(d, a.accessKey);
      await d.accounts.delete(row.id);
      await recordEffect(
        d,
        ctx,
        'SERVICE_ACCOUNT_DELETE',
        'service_account',
        String(row.id),
      );
      return { deleted: true, accessKey: a.accessKey };
    },
  };

  const saScope: Gated<{ accessKey: string; allowedBuckets: string[] }> = {
    action: 'service_account_set_scope',
    input: z.object({ accessKey: accessKeyIn, allowedBuckets: scopeIn }),
    describePrepare:
      'STEP 1 of 2. Changes nothing. Returns an approval id and the old and new bucket scope. Show it to a human before calling service_account_set_scope_execute. A scope of "all buckets" cannot be set through MCP.',
    describeExecute:
      'STEP 2 of 2. Replaces the bucket scope of the approved service account.',
    payload: (a) => ({
      accessKey: a.accessKey,
      allowedBuckets: [...new Set(a.allowedBuckets)].sort(),
      action: 'set_scope',
    }),
    prepare: async (_ctx, a) => {
      const row = await accountByKey(d, a.accessKey);
      const after = [...new Set(a.allowedBuckets)].sort();
      for (const b of after) await requireBucket(d, b);
      return {
        summary: { accessKey: a.accessKey, before: row.allowedBuckets, after },
        humanSummary: `Change the scope of ${a.accessKey} ("${escapeForDisplay(row.label ?? '')}") from ${row.allowedBuckets ? row.allowedBuckets.map((b) => escapeForDisplay(b)).join(', ') : 'ALL buckets'} to ${after.map((b) => escapeForDisplay(b)).join(', ')}.`,
      };
    },
    run: async (ctx, a) => {
      const row = await accountByKey(d, a.accessKey);
      const after = await d.accounts.updateAllowedBuckets(
        row.id,
        a.allowedBuckets,
      );
      await recordEffect(
        d,
        ctx,
        'SERVICE_ACCOUNT_SCOPE',
        'service_account',
        String(row.id),
        { allowedBuckets: after },
      );
      return { accessKey: a.accessKey, allowedBuckets: after };
    },
  };

  const saRotate: Gated<{ accessKey: string }> = {
    action: 'service_account_rotate',
    input: z.object({ accessKey: accessKeyIn }),
    describePrepare:
      'STEP 1 of 2. Changes nothing. Rotation creates a NEW service account with the same label and scope; the old one keeps working until it is deleted with its own approval, so clients can move over. Returns an approval id; show the summary to a human before calling service_account_rotate_execute.',
    describeExecute:
      'STEP 2 of 2. Creates the replacement account and returns its access key id and a one-time claim for the secret. The old account is NOT touched.',
    payload: (a) => ({ accessKey: a.accessKey, action: 'rotate' }),
    prepare: async (_ctx, a) => {
      const row = await accountByKey(d, a.accessKey);
      if (row.disabled)
        throw new ToolError('conflict', 'the account is disabled');
      if (row.allowedBuckets === null) {
        throw new ToolError(
          'invalid_input',
          'an account without a bucket scope cannot be rotated through MCP; scope it first',
        );
      }
      return {
        summary: {
          accessKey: a.accessKey,
          label: row.label,
          allowedBuckets: row.allowedBuckets,
        },
        humanSummary: `Create a replacement for ${a.accessKey} ("${escapeForDisplay(row.label ?? '')}") with the same scope (${row.allowedBuckets.map((b) => escapeForDisplay(b)).join(', ')}). The old key keeps working until you delete it.`,
      };
    },
    run: async (ctx, a) => {
      const row = await accountByKey(d, a.accessKey);
      const created = await d.accounts.create(row.label, row.allowedBuckets);
      const claim = await sealClaim(
        d,
        ctx.tokenId,
        created.accessKey,
        created.secretKey,
      );
      await recordEffect(
        d,
        ctx,
        'SERVICE_ACCOUNT_CREATE',
        'service_account',
        created.accessKey,
        { label: created.label, replaces: a.accessKey },
      );
      return {
        accessKey: created.accessKey,
        replaces: a.accessKey,
        label: created.label,
        allowedBuckets: created.allowedBuckets,
        claim,
      };
    },
  };

  return [
    ...pair(d, bucketDelete),
    ...pair(d, objectDelete),
    ...pair(d, setPublic),
    ...pair(d, inlineOn),
    ...pair(d, saCreate),
    ...pair(d, saDelete),
    ...pair(d, saScope),
    ...pair(d, saRotate),
  ];
}
