import { Module } from '@nestjs/common';
import { MetricsController } from './metrics.controller';
import { MetricsGauges } from './metrics-gauges.service';
import { MetricsRegistry, metrics } from './metrics.registry';

@Module({
  controllers: [MetricsController],
  providers: [MetricsGauges, { provide: MetricsRegistry, useValue: metrics }],
  exports: [MetricsRegistry],
})
export class MetricsModule {}
