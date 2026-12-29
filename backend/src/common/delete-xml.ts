/**
 * Restricted parser for the DeleteObjects request body. It is deliberately NOT a general XML parser: it accepts
 * only the elements of the request (Delete, Quiet, Object, Key, VersionId, ETag, ...) and refuses anything that
 * could be abused (DOCTYPE, entity declarations, processing instructions other than the XML declaration, unknown
 * entity references, oversize bodies). It scans once, left to right: no recursion, no backtracking.
 */
export const MAX_DELETE_BODY_BYTES = 1024 * 1024;
export const MAX_DELETE_KEYS = 1000;

export class DeleteXmlError extends Error {
  readonly code = 'MalformedXML';
  constructor(message: string) {
    super(message);
  }
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decode(text: string): string {
  if (!text.includes('&')) return text;
  return text
    .replace(
      /&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z]+);/g,
      (_m, ref: string) => {
        if (ref[0] === '#') {
          const cp =
            ref[1] === 'x'
              ? parseInt(ref.slice(2), 16)
              : parseInt(ref.slice(1), 10);
          if (
            !Number.isInteger(cp) ||
            cp === 0 ||
            cp > 0x10ffff ||
            (cp >= 0xd800 && cp <= 0xdfff)
          ) {
            throw new DeleteXmlError('Invalid character reference');
          }
          return String.fromCodePoint(cp);
        }
        const v = ENTITIES[ref];
        if (v === undefined)
          throw new DeleteXmlError(`Undefined entity &${ref};`);
        return v;
      },
    )
    .replace(/&(?![#A-Za-z])/g, () => {
      throw new DeleteXmlError('Bare ampersand');
    });
}

type Token =
  | { t: 'open'; name: string }
  | { t: 'close'; name: string }
  | { t: 'text'; text: string };

function* tokenize(xml: string): Generator<Token> {
  let i = 0;
  const n = xml.length;
  // optional XML declaration at the very start
  const decl = /^\s*<\?xml\s[^>]*\?>/.exec(xml);
  if (decl) i = decl[0].length;
  while (i < n) {
    if (xml[i] !== '<') {
      const j = xml.indexOf('<', i);
      const end = j === -1 ? n : j;
      yield { t: 'text', text: xml.slice(i, end) };
      i = end;
      continue;
    }
    if (xml.startsWith('<![CDATA[', i)) {
      const j = xml.indexOf(']]>', i + 9);
      if (j === -1) throw new DeleteXmlError('Unterminated CDATA');
      yield {
        t: 'text',
        text: xml
          .slice(i + 9, j)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;'),
      };
      i = j + 3;
      continue;
    }
    if (xml.startsWith('<!', i) || xml.startsWith('<?', i)) {
      // DOCTYPE, entity declarations, comments and processing instructions are not part of this request
      throw new DeleteXmlError(
        'DOCTYPE, comments and processing instructions are not allowed',
      );
    }
    const close = xml[i + 1] === '/';
    const gt = xml.indexOf('>', i);
    if (gt === -1) throw new DeleteXmlError('Unterminated tag');
    const inner = xml.slice(i + (close ? 2 : 1), gt);
    if (inner.endsWith('/'))
      throw new DeleteXmlError('Empty-element tags are not valid here');
    const m = /^([A-Za-z_][\w.-]*)(\s+[^<>]*)?$/.exec(inner.trim());
    if (!m) throw new DeleteXmlError('Malformed tag');
    if (close && m[2]) throw new DeleteXmlError('Malformed closing tag');
    // attributes (xmlns) are tolerated and ignored
    yield close ? { t: 'close', name: m[1] } : { t: 'open', name: m[1] };
    i = gt + 1;
  }
}

export type DeleteRequest = { quiet: boolean; keys: string[] };

export function parseDeleteRequest(xml: string): DeleteRequest {
  if (Buffer.byteLength(xml, 'utf8') > MAX_DELETE_BODY_BYTES) {
    throw new DeleteXmlError('The request body is too large');
  }
  if (xml.includes('\u0000')) throw new DeleteXmlError('NUL is not allowed');
  const stack: string[] = [];
  const keys: string[] = [];
  let quiet = false;
  let sawRoot = false;
  let rootClosed = false;
  let textBuf = '';
  let objectHasKey = false;

  for (const tok of tokenize(xml)) {
    if (tok.t === 'text') {
      if (stack.length === 0) {
        if (tok.text.trim() !== '')
          throw new DeleteXmlError('Text outside the root element');
        continue;
      }
      const top = stack[stack.length - 1];
      if (top === 'Key' || top === 'Quiet') textBuf += tok.text;
      else if (tok.text.trim() !== '') textBuf += ''; // ignorable text between elements
      continue;
    }
    if (tok.t === 'open') {
      if (rootClosed)
        throw new DeleteXmlError('Content after the root element');
      if (stack.length === 0) {
        if (tok.name !== 'Delete')
          throw new DeleteXmlError('The root element must be Delete');
        sawRoot = true;
      } else if (stack.length === 1) {
        if (tok.name === 'Object') objectHasKey = false;
        else if (tok.name !== 'Quiet')
          throw new DeleteXmlError(`Unexpected element ${tok.name}`);
      } else if (stack.length === 2 && stack[1] === 'Object') {
        // Key, VersionId, ETag, LastModifiedTime, Size are accepted; only Key is used
        if (
          !['Key', 'VersionId', 'ETag', 'LastModifiedTime', 'Size'].includes(
            tok.name,
          )
        ) {
          throw new DeleteXmlError(`Unexpected element ${tok.name}`);
        }
      } else {
        throw new DeleteXmlError('Unexpected nesting');
      }
      stack.push(tok.name);
      textBuf = '';
      continue;
    }
    // close
    const open = stack.pop();
    if (open !== tok.name) throw new DeleteXmlError('Mismatched closing tag');
    if (tok.name === 'Key' && stack[stack.length - 1] === 'Object') {
      const key = decode(textBuf);
      if (key === '') throw new DeleteXmlError('Empty key');
      if (keys.length >= MAX_DELETE_KEYS) {
        throw new DeleteXmlError(
          `A request may delete at most ${MAX_DELETE_KEYS} keys`,
        );
      }
      keys.push(key);
      objectHasKey = true;
    } else if (tok.name === 'Quiet') {
      quiet = decode(textBuf).trim().toLowerCase() === 'true';
    } else if (tok.name === 'Object') {
      if (!objectHasKey) throw new DeleteXmlError('Object without Key');
    } else if (tok.name === 'Delete') {
      rootClosed = true;
    }
    textBuf = '';
  }
  if (stack.length !== 0 || !sawRoot)
    throw new DeleteXmlError('The XML you provided was not well-formed');
  if (keys.length === 0)
    throw new DeleteXmlError('At least one Object is required');
  return { quiet, keys };
}
