import { BadRequestException } from '@nestjs/common';
import { PositiveIntPipe, parsePositiveInt } from './positive-int.pipe';

describe('PositiveIntPipe', () => {
  const pipe = new PositiveIntPipe();
  const meta = { type: 'param' as const, metatype: String, data: 'id' };

  it.each([
    ['1', 1],
    ['42', 42],
    ['9007199254740991', Number.MAX_SAFE_INTEGER],
  ])('parsePositiveInt accepts %s as the number %d', (raw, n) => {
    expect(parsePositiveInt(raw)).toBe(n);
  });

  it('the pipe returns the validated value as a STRING so a string-typed parameter stays a string', () => {
    expect(pipe.transform('42', meta)).toBe('42');
    expect(typeof pipe.transform('42', meta)).toBe('string');
  });

  it.each([
    'None',
    'abc',
    '',
    ' ',
    '0',
    '-1',
    '+1',
    '1.5',
    '1e3',
    '0x10',
    '010',
    'NaN',
    'Infinity',
    '9007199254740992',
    '99999999999999999999',
    '1 ',
    ' 1',
    '1\n',
    '١٢٣', // Arabic-Indic digits
  ])('refuses %p with a 400 that names the parameter, not the value', (raw) => {
    let caught: unknown;
    try {
      pipe.transform(raw, meta);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    expect(
      JSON.stringify((caught as BadRequestException).getResponse()),
    ).toContain('id');
    // the offending value is not reflected back (checked for values distinctive enough to be searched for:
    // a lone space or "0" would match the JSON envelope itself, e.g. the 0 in "statusCode":400)
    if (raw.trim().length >= 3) {
      expect(
        JSON.stringify((caught as BadRequestException).getResponse()),
      ).not.toContain(raw);
    }
  });

  it('accepts a value a global ValidationPipe({ transform: true }) has already turned into a number, if it is a positive safe integer', () => {
    // the admin app registers a global transforming ValidationPipe, which runs BEFORE this pipe
    expect(parsePositiveInt(5)).toBe(5);
    expect(parsePositiveInt(987654)).toBe(987654);
    expect(pipe.transform(987654 as unknown as string, meta)).toBe('987654');
  });

  it.each([0, -1, 1.5, NaN, Infinity, 2 ** 53, undefined, null, {}, []])(
    'refuses the non-string value %p that is not a positive safe integer',
    (v) => {
      expect(() => pipe.transform(v as unknown as string, meta)).toThrow(
        BadRequestException,
      );
    },
  );
});
