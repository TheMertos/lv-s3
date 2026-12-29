/**
 * Decoding of XML character data as S3 clients write it. A single left-to-right pass: an entity that decodes to
 * `&` followed by text is NOT decoded again (`&amp;#34;` stays the literal text `&#34;`), so a client cannot
 * smuggle a second level of escaping past a comparison.
 *
 * Accepted: the five predefined entities, decimal (`&#34;`) and hexadecimal (`&#x22;`, `&#X22;`) character
 * references. Anything else is left as written, which never equals a real value and therefore never matches.
 * Real clients differ here: the AWS CLI and boto3 send a literal `"`, the AWS SDK for JavaScript `&quot;`,
 * and rclone (Go `encoding/xml`) `&#34;`.
 */
const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

export function decodeXmlText(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(
    /&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z]{2,4});/g,
    (whole, ref: string) => {
      if (ref[0] === '#') {
        const cp =
          ref[1] === 'x' || ref[1] === 'X'
            ? parseInt(ref.slice(2), 16)
            : parseInt(ref.slice(1), 10);
        if (
          !Number.isInteger(cp) ||
          cp === 0 ||
          cp > 0x10ffff ||
          (cp >= 0xd800 && cp <= 0xdfff)
        ) {
          return whole;
        }
        return String.fromCodePoint(cp);
      }
      return NAMED[ref] ?? whole;
    },
  );
}
