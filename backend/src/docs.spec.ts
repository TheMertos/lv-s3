import * as fs from 'fs';
import * as path from 'path';

/** Documentation checks: the threat table names evidence that exists, and the testing is never oversold. */
const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('security documentation', () => {
  it('every row of the STRIDE table names at least one test or evidence file that exists', () => {
    const rows = read('SECURITY.md')
      .split('\n')
      .filter((l) => /^\| [A-Z]\d+ \|/.test(l));
    expect(rows.length).toBeGreaterThanOrEqual(18);
    const missing: string[] = [];
    for (const row of rows) {
      const cells = row.split('|').map((c) => c.trim());
      const evidence = cells[cells.length - 2] ?? '';
      const files = [...evidence.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
      if (files.length === 0) missing.push(`${cells[1]}: no evidence named`);
      for (const f of files) {
        if (!fs.existsSync(path.join(ROOT, f)))
          missing.push(`${cells[1]}: ${f}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('claims of independent, audited, pen-tested or certified testing only appear in a sentence that denies them', () => {
    const files = [
      'README.md',
      'SECURITY.md',
      'CHANGELOG.md',
      ...fs
        .readdirSync(path.join(ROOT, 'docs'))
        .filter((f) => f.endsWith('.md'))
        .map((f) => `docs/${f}`),
    ];
    const words =
      /\b(independent(ly)?|externally audited|pen-?tested|penetration[- ]tested|certified)\b/i;
    const offenders: string[] = [];
    for (const f of files) {
      const sentences = read(f).split(/(?<=[.!?])\s+|\n+/);
      for (const s of sentences) {
        if (words.test(s) && !/\b(not|none|no|never|nor|neither)\b/i.test(s))
          offenders.push(`${f}: ${s.slice(0, 120)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('docs/mcp.md and the README do not promise what the server does not do', () => {
    const doc = read('docs/mcp.md');
    expect(doc).toMatch(/36/);
    expect(doc).toMatch(/Never routed by the public ingress/);
    expect(read('SECURITY.md')).toMatch(/prompt injection/i);
    expect(read('SECURITY.md')).toMatch(/does \*\*not\*\* give you/);
  });

  it('docs/s3-api-coverage.md lists the registry operations and the known gaps', () => {
    const doc = read('docs/s3-api-coverage.md');
    for (const op of [
      'CopyObject',
      'UploadPartCopy',
      'DeleteObjects',
      'ListMultipartUploads',
      'ListObjectsV2',
      'AbortMultipartUpload',
    ]) {
      expect(doc).toContain(op);
    }
    expect(doc).toMatch(/Not supported/);
    expect(doc).toMatch(/versionId/);
    expect(read('README.md')).toContain('docs/s3-api-coverage.md');
  });
});
