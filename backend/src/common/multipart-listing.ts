/** One open multipart upload as ListMultipartUploads sees it. */
export type OpenUpload = {
  key: string;
  uploadId: string;
  initiated: Date;
  /** Insertion order, the tie-break for uploads of one key started in the same millisecond. */
  seq: number;
};

export type UploadsPage = {
  uploads: OpenUpload[];
  commonPrefixes: string[];
  isTruncated: boolean;
  nextKeyMarker?: string;
  nextUploadIdMarker?: string;
};

const byUtf8 = (a: string, b: string) =>
  Buffer.compare(Buffer.from(a), Buffer.from(b));

/**
 * S3 ListMultipartUploads paging: uploads sorted by key (UTF-8 binary), then by initiation time; `prefix` filters,
 * `delimiter` rolls keys up into CommonPrefixes (one entry each, counted against `maxUploads` like an upload);
 * `keyMarker` / `uploadIdMarker` resume after the previous page.
 * - keyMarker alone: keys strictly greater than it.
 * - keyMarker + uploadIdMarker: the same key's uploads that sort after that upload, then greater keys.
 * - uploadIdMarker without keyMarker is ignored (S3 does the same).
 */
export function pageOpenUploads(
  all: OpenUpload[],
  opts: {
    prefix?: string;
    delimiter?: string;
    keyMarker?: string;
    uploadIdMarker?: string;
    maxUploads: number;
  },
): UploadsPage {
  const prefix = opts.prefix ?? '';
  const delimiter = opts.delimiter ?? '';
  const sorted = all
    .filter((u) => u.key.startsWith(prefix))
    .sort(
      (a, b) =>
        byUtf8(a.key, b.key) ||
        a.initiated.getTime() - b.initiated.getTime() ||
        a.seq - b.seq,
    );

  let start = 0;
  if (opts.keyMarker !== undefined && opts.keyMarker !== '') {
    const km = opts.keyMarker;
    const marker =
      opts.uploadIdMarker !== undefined && opts.uploadIdMarker !== ''
        ? sorted.findIndex(
            (u) => u.key === km && u.uploadId === opts.uploadIdMarker,
          )
        : -1;
    if (marker >= 0) start = marker + 1;
    else start = sorted.findIndex((u) => byUtf8(u.key, km) > 0);
    if (start === -1) start = sorted.length;
    // A marker that is itself a rolled-up prefix (S3 hands the prefix out as NextKeyMarker): skip all of its keys.
    if (delimiter !== '' && km.startsWith(prefix)) {
      const rest = km.slice(prefix.length);
      const cut = rest.indexOf(delimiter);
      if (cut !== -1 && marker < 0) {
        const rolled = prefix + rest.slice(0, cut + delimiter.length);
        while (start < sorted.length && sorted[start].key.startsWith(rolled))
          start++;
      }
    }
  }

  const uploads: OpenUpload[] = [];
  const commonPrefixes: string[] = [];
  let count = 0;
  let last: OpenUpload | undefined;
  let i = start;
  for (; i < sorted.length; i++) {
    const u = sorted[i];
    const rest = u.key.slice(prefix.length);
    const cut = delimiter === '' ? -1 : rest.indexOf(delimiter);
    if (cut !== -1) {
      const rolled = prefix + rest.slice(0, cut + delimiter.length);
      if (commonPrefixes[commonPrefixes.length - 1] === rolled) {
        last = u;
        continue; // already counted
      }
      if (count >= opts.maxUploads) break;
      commonPrefixes.push(rolled);
      count++;
      last = u;
      continue;
    }
    if (count >= opts.maxUploads) break;
    uploads.push(u);
    count++;
    last = u;
  }
  const isTruncated = i < sorted.length;
  return {
    uploads,
    commonPrefixes,
    isTruncated,
    ...(isTruncated && last
      ? { nextKeyMarker: last.key, nextUploadIdMarker: last.uploadId }
      : {}),
  };
}
