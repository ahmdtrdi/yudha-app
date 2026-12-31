import { ConfigService } from '@nestjs/config';
import { GoogleAuth } from 'google-auth-library';
import { createHash } from 'node:crypto';
import { SupabaseService } from '../supabase/supabase.service';
import { PlayBillingService } from './play-billing.service';

describe('Play billing delivery', () => {
  const user = 'test-buyer';
  const token = 'test-token';
  const coin = {
    testPurchaseContext: {},
    obfuscatedExternalAccountId: createHash('sha256')
      .update(user)
      .digest('hex'),
    purchaseStateContext: { purchaseState: 'PURCHASED' },
    productLineItem: [
      { productId: 'ycoin_500', productOfferDetails: { quantity: 1 } },
    ],
  };
  afterEach(() => jest.restoreAllMocks());

  function setup() {
    const calls: string[] = [];
    const rpc = jest.fn().mockImplementation(() => {
      calls.push('grant');
      return { error: null };
    });
    const query = {
      eq: jest.fn().mockReturnThis(),
      update: jest.fn().mockReturnThis(),
    };
    const db = {
      getClient: () => ({ rpc, from: () => query }),
    } as unknown as SupabaseService;
    const request = jest
      .fn()
      .mockImplementation(({ method }: { method: string }) => {
        calls.push(method);
        return { data: method === 'GET' ? coin : {} };
      });
    jest
      .spyOn(GoogleAuth.prototype, 'getClient')
      .mockResolvedValue({ request } as never);
    const billing = new PlayBillingService(
      db,
      new ConfigService({
        GOOGLE_PLAY_BILLING_MODE: 'test',
        GOOGLE_PLAY_TEST_USER_IDS: user,
      }),
    );
    return { billing, calls, rpc, request };
  }

  it('consumes only after a successful durable grant', async () => {
    const { billing, calls, rpc, request } = setup();
    await billing.verify(user, 'ycoin_500', token);
    expect(calls).toEqual(['GET', 'grant', 'POST']);
    expect(rpc).toHaveBeenCalledWith(
      'apply_google_play_purchase',
      expect.objectContaining({ p_units: 1, p_user_id: user }),
    );
    const consumeCall = request.mock.calls[1] as [{ url: string }];
    expect(consumeCall[0].url).toMatch(/:consume$/);
  });

  it('leaves a purchase unconsumed when persistence fails', async () => {
    const { billing, rpc, request } = setup();
    rpc.mockResolvedValueOnce({ error: { message: 'offline' } });
    await expect(billing.verify(user, 'ycoin_500', token)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('keeps unlisted pilot users and unsigned push events away from the publisher API', async () => {
    const { billing, request } = setup();
    await expect(billing.verify('pilot', 'ycoin_500', token)).rejects.toThrow();
    await expect(billing.notification(undefined, '')).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
});
