import { Module } from '@nestjs/common';
import { CronLockService } from '../common/cron-lock.service';
import { SupabaseService } from './supabase.service';

@Module({
  providers: [SupabaseService, CronLockService],
  exports: [SupabaseService, CronLockService],
})
export class SupabaseModule {}
