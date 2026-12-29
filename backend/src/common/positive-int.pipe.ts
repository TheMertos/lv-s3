import {
  ArgumentMetadata,
  BadRequestException,
  Injectable,
  PipeTransform,
} from '@nestjs/common';

/**
 * Parses a positive safe integer written in plain decimal: no sign, exponent, padding, whitespace, hex or
 * non-ASCII digits. A number that a global transforming ValidationPipe has already produced is accepted only
 * if it is itself a positive safe integer. Anything else throws a 400 that names the parameter and never
 * echoes the value, instead of reaching the database as `NaN` and coming back as a 500 with SQL text.
 */
export function parsePositiveInt(value: unknown, name = 'id'): number {
  const bad = () =>
    new BadRequestException(`${name} must be a positive integer`);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 1) throw bad();
    return value;
  }
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,15}$/.test(value))
    throw bad();
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw bad();
  return n;
}

/**
 * Pipe form of {@link parsePositiveInt}. Declare the route parameter as `string` when using it: the admin app
 * registers a global `ValidationPipe({ transform: true, enableImplicitConversion: true })` that turns a
 * `number`-typed parameter into `Number(raw)` BEFORE parameter pipes run, which would make `1e3` become 1000.
 * A `string`-typed parameter reaches this pipe untouched; call {@link parsePositiveInt} again in the handler
 * (it is idempotent) to get the number.
 */
@Injectable()
export class PositiveIntPipe implements PipeTransform<string | number, string> {
  transform(value: string | number, metadata: ArgumentMetadata): string {
    return String(parsePositiveInt(value, metadata.data ?? 'id'));
  }
}
