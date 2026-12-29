export type ListEntry = {
  key: string;
  size: number;
  lastModified: Date;
  etag: string;
};

export type ListOptions = {
  prefix?: string;
  delimiter?: string;
  maxKeys?: number;
  /** Exclusive lower bound: v1 `marker`, v2 `start-after` or the key decoded from a continuation token. */
  after?: string;
};

export type ListResult = {
  objects: ListEntry[];
  commonPrefixes: string[];
  isTruncated: boolean;
  /** Last entry returned (a key or a common prefix): feed it back as `after` for the next page. */
  nextMarker?: string;
};

/** S3 hard limit and default for max-keys. */
export const MAX_LIST_KEYS = 1000;

/** UTF-8 byte order, which is the order S3 lists in (JS `<` compares UTF-16 code units and differs above U+FFFF). */
export function compareKeys(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Applies S3 ListObjects semantics to a set of keys: prefix filter, delimiter roll-up into CommonPrefixes,
 * exclusive marker, and pagination in which keys and common prefixes count together against max-keys.
 */
export function listFromKeys(
  entries: ListEntry[],
  opts: ListOptions,
): ListResult {
  const prefix = opts.prefix ?? '';
  const delimiter = opts.delimiter ?? '';
  const max = Math.max(
    0,
    Math.min(opts.maxKeys ?? MAX_LIST_KEYS, MAX_LIST_KEYS),
  );
  const after = opts.after;

  const sorted = entries
    .filter((e) => e.key.startsWith(prefix))
    .sort((a, b) => compareKeys(a.key, b.key));

  const objects: ListEntry[] = [];
  const commonPrefixes: string[] = [];
  let count = 0;
  let lastReturned: string | undefined;
  let isTruncated = false;
  let lastPrefix: string | undefined;

  for (const e of sorted) {
    let rolled: string | undefined;
    if (delimiter) {
      const idx = e.key.indexOf(delimiter, prefix.length);
      if (idx !== -1) rolled = e.key.slice(0, idx + delimiter.length);
    }
    const name = rolled ?? e.key;

    // exclusive marker: a marker inside a rolled-up prefix skips the whole prefix
    if (after !== undefined) {
      if (rolled !== undefined) {
        if (compareKeys(rolled, after) <= 0 && !after.startsWith(rolled))
          continue;
        if (after.startsWith(rolled)) continue;
      } else if (compareKeys(e.key, after) <= 0) {
        continue;
      }
    }
    if (rolled !== undefined && rolled === lastPrefix) continue; // same prefix again

    if (count >= max) {
      isTruncated = max > 0;
      break;
    }
    if (rolled !== undefined) {
      commonPrefixes.push(rolled);
      lastPrefix = rolled;
    } else {
      objects.push(e);
    }
    count++;
    lastReturned = name;
  }

  return {
    objects,
    commonPrefixes,
    isTruncated,
    nextMarker: isTruncated ? lastReturned : undefined,
  };
}
