import { Module } from '@nestjs/common';
import { MultipartModule } from '../multipart/multipart.module';
import { StorageModule } from '../storage/storage.module';
import { MaintenanceService } from './maintenance.service';

@Module({
  imports: [StorageModule, MultipartModule],
  providers: [MaintenanceService],
  exports: [MaintenanceService],
})
export class MaintenanceModule {}
