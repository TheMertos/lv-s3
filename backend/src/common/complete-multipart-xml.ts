import { decodeXmlText } from './xml-entities';

export type CompletePart = { partNumber: number; etag?: string };

/** The Complete body lists at most 10 000 parts; a longer list is refused by the service anyway. */
const MAX_PARTS = 10_000;

/**
 * Reads the parts of a CompleteMultipartUpload body in ONE left-to-right pass (no nested lazy quantifiers, so
 * adversarial input cannot make it quadratic). Element names are matched case-insensitively. ETags are decoded
 * with {@link decodeXmlText} (literal quote, `&quot;`, `&#34;`, `&#x22;`), stripped of one pair of surrounding
 * quotes and lower-cased.
 */
export function parseCompleteMultipartXml(xml: string): CompletePart[] {
  const parts: CompletePart[] = [];
  const lower = xml.toLowerCase();
  let pos = 0;
  while (parts.length < MAX_PARTS) {
    const open = lower.indexOf('<part>', pos);
    if (open < 0) break;
    const close = lower.indexOf('</part>', open + 6);
    if (close < 0) break;
    const inner = xml.slice(open + 6, close);
    const innerLower = lower.slice(open + 6, close);
    pos = close + 7;

    const num = textOf(inner, innerLower, 'partnumber');
    if (num === undefined || !/^\s*\d{1,9}\s*$/.test(num)) continue;
    const rawEtag = textOf(inner, innerLower, 'etag');
    parts.push({
      partNumber: parseInt(num, 10),
      etag:
        rawEtag === undefined
          ? undefined
          : decodeXmlText(rawEtag.trim()).replace(/^"|"$/g, '').toLowerCase(),
    });
  }
  return parts;
}

/** Text between `<name>` and `</name>` inside one Part, or undefined. */
function textOf(
  inner: string,
  innerLower: string,
  name: string,
): string | undefined {
  const start = innerLower.indexOf(`<${name}>`);
  if (start < 0) return undefined;
  const from = start + name.length + 2;
  const end = innerLower.indexOf(`</${name}>`, from);
  if (end < 0) return undefined;
  return inner.slice(from, end);
}
