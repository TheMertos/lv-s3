import { parseCompleteMultipartXml } from './complete-multipart-xml';

const PART = (n: number, etag: string) =>
  `<Part><ETag>${etag}</ETag><PartNumber>${n}</PartNumber></Part>`;
const wrap = (inner: string) =>
  `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${inner}</CompleteMultipartUpload>`;

describe('parseCompleteMultipartXml: ETags as every real client writes them', () => {
  const H = '469e898eb45c9c6d59f67ceefb81e9ca';

  it.each([
    ['literal quotes (aws-cli, boto3)', `"${H}"`],
    ['named entity (AWS SDK for JavaScript)', `&quot;${H}&quot;`],
    ['decimal character reference (rclone, Go encoding/xml)', `&#34;${H}&#34;`],
    ['hexadecimal character reference', `&#x22;${H}&#x22;`],
    ['upper-case hexadecimal reference', `&#X22;${H}&#X22;`],
    ['no quotes at all', H],
    ['surrounding whitespace', `  "${H}"  `],
    ['mixed forms', `&#34;${H}"`],
  ])('reads %s', (_name, wire) => {
    expect(parseCompleteMultipartXml(wrap(PART(1, wire)))).toEqual([
      { partNumber: 1, etag: H },
    ]);
  });

  it('lower-cases the ETag so comparison is case-insensitive', () => {
    expect(
      parseCompleteMultipartXml(wrap(PART(1, `"${H.toUpperCase()}"`)))[0].etag,
    ).toBe(H);
  });

  it('keeps the part order and numbers of several parts', () => {
    const xml = wrap(
      PART(1, `&#34;aa&#34;`) + PART(2, `&quot;bb&quot;`) + PART(3, `"cc"`),
    );
    expect(parseCompleteMultipartXml(xml)).toEqual([
      { partNumber: 1, etag: 'aa' },
      { partNumber: 2, etag: 'bb' },
      { partNumber: 3, etag: 'cc' },
    ]);
  });

  it('a part without an ETag is still listed (the service decides), with etag undefined', () => {
    const xml = wrap('<Part><PartNumber>4</PartNumber></Part>');
    expect(parseCompleteMultipartXml(xml)).toEqual([
      { partNumber: 4, etag: undefined },
    ]);
  });

  it('does not decode a double-escaped entity (&amp;#34; stays text, so it cannot match a real ETag)', () => {
    const r = parseCompleteMultipartXml(
      wrap(PART(1, `&amp;#34;${H}&amp;#34;`)),
    );
    expect(r[0].etag).not.toBe(H);
  });

  it('ignores a Part without a PartNumber', () => {
    expect(
      parseCompleteMultipartXml(wrap('<Part><ETag>"x"</ETag></Part>')),
    ).toEqual([]);
  });

  it('is case-insensitive about element names, as the previous parser was', () => {
    const xml =
      '<completemultipartupload><part><etag>&#34;ab&#34;</etag><partnumber>2</partnumber></part></completemultipartupload>';
    expect(parseCompleteMultipartXml(xml)).toEqual([
      { partNumber: 2, etag: 'ab' },
    ]);
  });

  it('survives hostile input without throwing or hanging', () => {
    const t = Date.now();
    const evil = '<Part>'.repeat(20000) + '<PartNumber>' + '9'.repeat(100000);
    expect(() => parseCompleteMultipartXml(evil)).not.toThrow();
    expect(Date.now() - t).toBeLessThan(2000);
  });
});
