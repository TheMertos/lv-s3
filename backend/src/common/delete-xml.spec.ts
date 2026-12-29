import { DeleteXmlError, parseDeleteRequest } from './delete-xml';

describe('parseDeleteRequest (DeleteObjects body)', () => {
  it('parses keys and the Quiet flag', () => {
    expect(
      parseDeleteRequest(
        '<Delete><Quiet>true</Quiet><Object><Key>a.txt</Key></Object><Object><Key>dir/b.txt</Key></Object></Delete>',
      ),
    ).toEqual({ quiet: true, keys: ['a.txt', 'dir/b.txt'] });
  });

  it('accepts the S3 namespace, an XML declaration, whitespace and VersionId (ignored)', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Object>
    <Key>a.txt</Key>
    <VersionId>null</VersionId>
  </Object>
</Delete>`;
    expect(parseDeleteRequest(xml)).toEqual({ quiet: false, keys: ['a.txt'] });
  });

  it('decodes the five predefined entities and numeric character references', () => {
    expect(
      parseDeleteRequest(
        '<Delete><Object><Key>a&amp;b &lt;c&gt; &quot;d&quot; &apos;e&apos; &#252; &#x1F600;</Key></Object></Delete>',
      ).keys,
    ).toEqual(['a&b <c> "d" \'e\' ü 😀']);
  });

  it('keeps leading and trailing spaces of a key (they are part of the key)', () => {
    expect(
      parseDeleteRequest(
        '<Delete><Object><Key> padded </Key></Object></Delete>',
      ).keys,
    ).toEqual([' padded ']);
  });

  it('supports CDATA keys', () => {
    expect(
      parseDeleteRequest(
        '<Delete><Object><Key><![CDATA[a<b>.txt]]></Key></Object></Delete>',
      ).keys,
    ).toEqual(['a<b>.txt']);
  });

  it('Quiet defaults to false and only "true" enables it', () => {
    expect(
      parseDeleteRequest(
        '<Delete><Quiet>false</Quiet><Object><Key>a</Key></Object></Delete>',
      ).quiet,
    ).toBe(false);
    expect(
      parseDeleteRequest(
        '<Delete><Quiet>TRUE</Quiet><Object><Key>a</Key></Object></Delete>',
      ).quiet,
    ).toBe(true);
  });

  it('refuses a DOCTYPE or entity declaration (billion laughs / external entities)', () => {
    expect(() =>
      parseDeleteRequest(
        '<!DOCTYPE d [<!ENTITY a "x">]><Delete><Object><Key>&a;</Key></Object></Delete>',
      ),
    ).toThrow(DeleteXmlError);
    expect(() =>
      parseDeleteRequest(
        '<!DOCTYPE d SYSTEM "file:///etc/passwd"><Delete><Object><Key>a</Key></Object></Delete>',
      ),
    ).toThrow(DeleteXmlError);
  });

  it('refuses an undefined entity reference instead of passing it through', () => {
    expect(() =>
      parseDeleteRequest('<Delete><Object><Key>&foo;</Key></Object></Delete>'),
    ).toThrow(DeleteXmlError);
  });

  it('refuses more than 1000 keys', () => {
    const xml = `<Delete>${Array.from({ length: 1001 }, (_, i) => `<Object><Key>k${i}</Key></Object>`).join('')}</Delete>`;
    expect(() => parseDeleteRequest(xml)).toThrow(/1000/);
    const ok = `<Delete>${Array.from({ length: 1000 }, (_, i) => `<Object><Key>k${i}</Key></Object>`).join('')}</Delete>`;
    expect(parseDeleteRequest(ok).keys).toHaveLength(1000);
  });

  it.each([
    ['not xml at all', 'hello'],
    ['empty', ''],
    ['wrong root', '<Remove><Object><Key>a</Key></Object></Remove>'],
    ['unclosed', '<Delete><Object><Key>a</Key></Delete>'],
    ['no objects', '<Delete></Delete>'],
    ['empty key', '<Delete><Object><Key></Key></Object></Delete>'],
    ['object without key', '<Delete><Object></Object></Delete>'],
    ['mismatched tags', '<Delete><Object><Key>a</Object></Key></Delete>'],
    ['trailing garbage', '<Delete><Object><Key>a</Key></Object></Delete><x/>'],
    ['NUL in a key', '<Delete><Object><Key>a\u0000b</Key></Object></Delete>'],
  ])('refuses %s as MalformedXML', (_n, xml) => {
    expect(() => parseDeleteRequest(xml)).toThrow(DeleteXmlError);
  });

  it('refuses a body larger than 1 MiB without parsing it', () => {
    const big =
      '<Delete>' + '<Object><Key>x</Key></Object>'.repeat(40000) + '</Delete>';
    expect(Buffer.byteLength(big)).toBeGreaterThan(1024 * 1024);
    expect(() => parseDeleteRequest(big)).toThrow(DeleteXmlError);
  });

  it('the parser itself enforces the 1 MiB limit (defence in depth behind the reader limit), measured in BYTES not characters', () => {
    // 600,000 two-byte characters = 1.2 MB of UTF-8 but only 600,000 JS characters
    const key = 'ü'.repeat(600_000);
    const xml = `<Delete><Object><Key>${key}</Key></Object></Delete>`;
    expect(xml.length).toBeLessThan(1024 * 1024);
    expect(Buffer.byteLength(xml, 'utf8')).toBeGreaterThan(1024 * 1024);
    expect(() => parseDeleteRequest(xml)).toThrow(/too large/);
  });

  it('is linear: a deeply repeated structure does not blow up', () => {
    const t = Date.now();
    const xml = `<Delete>${'<Object><Key>aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</Key></Object>'.repeat(1000)}</Delete>`;
    parseDeleteRequest(xml);
    expect(Date.now() - t).toBeLessThan(500);
  });
});
