import { Logger } from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import { CronLockService } from './cron-lock.service';

describe('CronLockService', () => {
  let rpc: jest.Mock;
  let service: CronLockService;

  beforeEach(() => {
    rpc = jest.fn();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const supabase = {
      getClient: () => ({ rpc }),
    } as unknown as SupabaseService;
    service = new CronLockService(supabase);
  });

  afterEach(() => jest.restoreAllMocks());

  it('acquires, executes task, and releases the lock', async () => {
    rpc
      .mockResolvedValueOnce({ data: true, error: null })
      .mockResolvedValueOnce({ data: true, error: null });

    const task = jest.fn().mockResolvedValue('ok');
    const outcome = await service.withLock('test-job', 45, task);

    expect(outcome).toEqual({ acquired: true, result: 'ok' });
    expect(task).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenNthCalledWith(1, 'acquire_cron_lock', {
      p_job_name: 'test-job',
      p_owner_id: service.getInstanceOwnerId(),
      p_lease_seconds: 45,
    });
    expect(rpc).toHaveBeenNthCalledWith(2, 'release_cron_lock', {
      p_job_name: 'test-job',
      p_owner_id: service.getInstanceOwnerId(),
    });
  });

  it('skips task execution when another replica holds the lock', async () => {
    rpc.mockResolvedValueOnce({ data: false, error: null });
    const task = jest.fn();

    const outcome = await service.withLock('test-job', 55, task);

    expect(outcome).toEqual({ acquired: false });
    expect(task).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the lock RPC errors', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'db offline' } });
    const task = jest.fn();

    const outcome = await service.withLock('test-job', 55, task);

    expect(outcome).toEqual({ acquired: false });
    expect(task).not.toHaveBeenCalled();
  });

  it('always releases the lock even when the task throws', async () => {
    rpc
      .mockResolvedValueOnce({ data: true, error: null })
      .mockResolvedValueOnce({ data: true, error: null });

    await expect(
      service.withLock('test-job', 55, () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');

    expect(rpc).toHaveBeenNthCalledWith(2, 'release_cron_lock', {
      p_job_name: 'test-job',
      p_owner_id: service.getInstanceOwnerId(),
    });
  });
});
