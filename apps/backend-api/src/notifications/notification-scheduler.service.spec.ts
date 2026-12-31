import { CronLockService } from '../common/cron-lock.service';
import { FirebasePushService } from './firebase-push.service';
import { NotificationSchedulerService } from './notification-scheduler.service';
import { NotificationsService } from './notifications.service';

function passthroughLock() {
  const withLock = jest.fn(
    async (_job: string, _lease: number, task: () => Promise<unknown>) => ({
      acquired: true,
      result: await task(),
    }),
  );
  return {
    withLock,
    service: { withLock } as unknown as CronLockService,
  };
}

describe('NotificationSchedulerService', () => {
  it('does not claim deliveries while the feature flag is disabled', async () => {
    const notifications = { claimDueDeliveries: jest.fn() };
    const push = { isEnabled: false };
    const cronLock = passthroughLock();
    const scheduler = new NotificationSchedulerService(
      notifications as unknown as NotificationsService,
      push as unknown as FirebasePushService,
      cronLock.service,
    );

    await scheduler.dispatchDueNotifications();

    expect(cronLock.withLock).not.toHaveBeenCalled();
    expect(notifications.claimDueDeliveries).not.toHaveBeenCalled();
  });

  it('marks successful deliveries sent', async () => {
    const delivery = { deliveryId: 'delivery-1' };
    const notifications = {
      claimDueDeliveries: jest.fn().mockResolvedValue([delivery]),
      markSent: jest.fn().mockResolvedValue(undefined),
      markFailed: jest.fn(),
    };
    const push = {
      isEnabled: true,
      send: jest.fn().mockResolvedValue('message-1'),
      errorMessage: jest.fn(),
      isPermanentError: jest.fn(),
    };
    const scheduler = new NotificationSchedulerService(
      notifications as unknown as NotificationsService,
      push as unknown as FirebasePushService,
      passthroughLock().service,
    );

    await scheduler.dispatchDueNotifications();

    expect(notifications.markSent).toHaveBeenCalledWith(
      'delivery-1',
      'message-1',
    );
    expect(notifications.markFailed).not.toHaveBeenCalled();
  });

  it('skips claiming deliveries when another instance holds the cron lock', async () => {
    const notifications = { claimDueDeliveries: jest.fn() };
    const push = { isEnabled: true };
    const withLock = jest.fn().mockResolvedValue({ acquired: false });
    const scheduler = new NotificationSchedulerService(
      notifications as unknown as NotificationsService,
      push as unknown as FirebasePushService,
      { withLock } as unknown as CronLockService,
    );

    await scheduler.dispatchDueNotifications();

    expect(withLock).toHaveBeenCalledWith(
      'daily-reminder-notifications',
      55,
      expect.any(Function),
    );
    expect(notifications.claimDueDeliveries).not.toHaveBeenCalled();
  });
});
