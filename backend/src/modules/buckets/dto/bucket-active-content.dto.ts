import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

export class BucketActiveContentDto {
  @ApiProperty({
    description:
      'true = HTML/SVG/XML objects of this bucket are shown inline (static website hosting). ' +
      'false (default) = they are always a download with a sandbox CSP.',
  })
  @IsBoolean()
  allowInline: boolean;
}
