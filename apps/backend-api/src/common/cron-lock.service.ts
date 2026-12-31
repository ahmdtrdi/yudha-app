import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { SupabaseService } from '../supabase/supabase.service';

@Injectable()
export class CronLockService {
  private readonly logger = new Logger(CronLockService.name);
  private readonly ownerId = `${hostname()}:${process.pid}:${randomUUID()}`;

  constructor(private readonly supabase: SupabaseService) {}

  getInstanceOwnerId(): string {
    return this.ownerId;
  }

  async withLock<T>(
    jobName: string,
    leaseSeconds: number,
    task: () => Promise<T>,
  ): Promise<{ acquired: boolean; result?: T }> {
    const acquired = await this.acquire(jobName, leaseSeconds);
    if (!acquired) {
      return { acquired: false };
    }

    try {
      const result = await task();
      return { acquired: true, result };
    } finally {
      await this.release(jobName);
    }
  }

  async acquire(jobName: string, leaseSeconds = 55): Promise<boolean> {
    try {
      const { data, error } = await this.supabase
        .getClient()
        .rpc('acquire_cron_lock', {
          p_job_name: jobName,
          p_owner_id: this.ownerId,
          p_lease_seconds: leaseSeconds,
        });
      if (error) {
        this.logger.warn(
          `Cron lock "${jobName}" unavailable (skipping run): ${error.message}`,
        );
        return false;
      }
      return data === true;
    } catch (error) {
      this.logger.warn(
        `Cron lock "${jobName}" acquire threw (skipping run): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  async release(jobName: string): Promise<void> {
    try {
      const { error } = await this.supabase
        .getClient()
        .rpc('release_cron_lock', {
          p_job_name: jobName,
          p_owner_id: this.ownerId,
        });
      if (error) {
        this.logger.warn(
          `Cron lock "${jobName}" release failed: ${error.message}`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Cron lock "${jobName}" release threw: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
