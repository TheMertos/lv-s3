import { listFromKeys, type ListEntry } from './list-engine';

const mk = (keys: string[]): ListEntry[] =>
  keys.map((key) => ({
    key,
    size: key.length,
    lastModified: new Date(0),
    etag: 'e',
  }));

const KEYS = [
  'a.txt',
  'b.txt',
  'dir/c.txt',
  'dir/d.txt',
  'dir/sub/e.txt',
  'z.txt',
];

describe('listFromKeys (S3 ListObjects semantics over a key set)', () => {
  it('returns every key sorted by UTF-8 byte order, regardless of input order', () => {
    const shuffled = [...KEYS].reverse();
    const r = listFromKeys(mk(shuffled), {});
    expect(r.objects.map((o) => o.key)).toEqual(KEYS);
    expect(r.isTruncated).toBe(false);
    expect(r.commonPrefixes).toEqual([]);
  });

  it('sorts by bytes, not by locale or UTF-16 units (S3 order)', () => {
    // U+1F600 (4 bytes, UTF-16 surrogates D83D DE00) sorts AFTER U+FF5E (3 bytes EF BD 9E) by UTF-8 bytes
    const keys = ['\uFF5E', '\u{1F600}', 'a', 'B', '\u00e9'];
    const r = listFromKeys(mk(keys), {});
    expect(r.objects.map((o) => o.key)).toEqual([
      'B',
      'a',
      '\u00e9',
      '\uFF5E',
      '\u{1F600}',
    ]);
  });

  it('filters by prefix', () => {
    expect(
      listFromKeys(mk(KEYS), { prefix: 'dir/' }).objects.map((o) => o.key),
    ).toEqual(['dir/c.txt', 'dir/d.txt', 'dir/sub/e.txt']);
  });

  describe('delimiter', () => {
    it('rolls keys up into CommonPrefixes', () => {
      const r = listFromKeys(mk(KEYS), { delimiter: '/' });
      expect(r.objects.map((o) => o.key)).toEqual(['a.txt', 'b.txt', 'z.txt']);
      expect(r.commonPrefixes).toEqual(['dir/']);
    });

    it('rolls up below a prefix', () => {
      const r = listFromKeys(mk(KEYS), { prefix: 'dir/', delimiter: '/' });
      expect(r.objects.map((o) => o.key)).toEqual(['dir/c.txt', 'dir/d.txt']);
      expect(r.commonPrefixes).toEqual(['dir/sub/']);
    });

    it('works with a delimiter other than slash and with a multi-character delimiter', () => {
      const keys = ['a-1', 'a-2', 'b--1', 'b--2', 'c'];
      expect(listFromKeys(mk(keys), { delimiter: '-' }).commonPrefixes).toEqual(
        ['a-', 'b-'],
      );
      expect(
        listFromKeys(mk(keys), { delimiter: '--' }).commonPrefixes,
      ).toEqual(['b--']);
    });

    it('a prefix that equals a key still lists that key, and the keys directly below it', () => {
      const r = listFromKeys(mk(['dir/', 'dir/a', 'dir/sub/b']), {
        prefix: 'dir/',
        delimiter: '/',
      });
      expect(r.objects.map((o) => o.key)).toEqual(['dir/', 'dir/a']);
      expect(r.commonPrefixes).toEqual(['dir/sub/']);
    });
  });

  describe('pagination counts keys AND common prefixes against max-keys', () => {
    it('stops after max-keys entries, mixed', () => {
      const r = listFromKeys(mk(KEYS), { delimiter: '/', maxKeys: 2 });
      // entries in order: a.txt, b.txt, dir/ (prefix), z.txt
      expect(r.objects.map((o) => o.key)).toEqual(['a.txt', 'b.txt']);
      expect(r.commonPrefixes).toEqual([]);
      expect(r.isTruncated).toBe(true);
      expect(r.nextMarker).toBe('b.txt');
    });

    it('a common prefix consumes one slot and never repeats on the next page', () => {
      const p1 = listFromKeys(mk(KEYS), { delimiter: '/', maxKeys: 3 });
      expect(p1.objects.map((o) => o.key)).toEqual(['a.txt', 'b.txt']);
      expect(p1.commonPrefixes).toEqual(['dir/']);
      expect(p1.isTruncated).toBe(true);
      expect(p1.nextMarker).toBe('dir/');
      const p2 = listFromKeys(mk(KEYS), {
        delimiter: '/',
        maxKeys: 3,
        after: p1.nextMarker,
      });
      expect(p2.objects.map((o) => o.key)).toEqual(['z.txt']);
      expect(p2.commonPrefixes).toEqual([]);
      expect(p2.isTruncated).toBe(false);
    });

    it('paging through everything with any page size yields each entry exactly once', () => {
      for (const size of [1, 2, 3, 4, 7, 100]) {
        const seen: string[] = [];
        let after: string | undefined;
        for (let guard = 0; guard < 50; guard++) {
          const r = listFromKeys(mk(KEYS), {
            delimiter: '/',
            maxKeys: size,
            after,
          });
          seen.push(...r.objects.map((o) => o.key), ...r.commonPrefixes);
          if (!r.isTruncated) break;
          after = r.nextMarker;
        }
        expect(seen.sort()).toEqual(['a.txt', 'b.txt', 'dir/', 'z.txt']);
      }
    });

    it('max-keys=0 returns nothing and is not truncated', () => {
      const r = listFromKeys(mk(KEYS), { maxKeys: 0 });
      expect(r.objects).toEqual([]);
      expect(r.isTruncated).toBe(false);
    });

    it('max-keys is capped at 1000', () => {
      const many = Array.from(
        { length: 1500 },
        (_, i) => `k${String(i).padStart(4, '0')}`,
      );
      const r = listFromKeys(mk(many), { maxKeys: 5000 });
      expect(r.objects).toHaveLength(1000);
      expect(r.isTruncated).toBe(true);
    });
  });

  describe('marker / start-after are exclusive', () => {
    it('excludes the marker key itself', () => {
      expect(
        listFromKeys(mk(KEYS), { after: 'b.txt' }).objects.map((o) => o.key)[0],
      ).toBe('dir/c.txt');
    });
    it('a marker that is not a key starts at the next greater key', () => {
      expect(
        listFromKeys(mk(KEYS), { after: 'c' }).objects.map((o) => o.key)[0],
      ).toBe('dir/c.txt');
    });
    it('a marker inside a rolled-up prefix skips the whole prefix (S3 behaviour)', () => {
      const r = listFromKeys(mk(KEYS), { delimiter: '/', after: 'dir/c.txt' });
      expect(r.commonPrefixes).toEqual([]);
      expect(r.objects.map((o) => o.key)).toEqual(['z.txt']);
    });
  });
});
