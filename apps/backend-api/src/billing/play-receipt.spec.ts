import { createHash } from 'node:crypto';
import { readCoinReceipt, readProReceipt, PRO } from './play-receipt';

const user = 'pembeli';
const account = createHash('sha256').update(user).digest('hex');
const coin = {
  obfuscatedExternalAccountId: account,
  testPurchaseContext: {},
  productLineItem: [
    { productId: 'ycoin_500', productOfferDetails: { quantity: 1 } },
  ],
  purchaseStateContext: { purchaseState: 'PURCHASED' },
};
const now = Date.parse('2026-11-25T00:00:00Z');
const sub = {
  testPurchase: {},
  externalAccountIdentifiers: { obfuscatedExternalAccountId: account },
  startTime: '2026-11-01T00:00:00Z',
  subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
  acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
  lineItems: [
    {
      productId: PRO,
      expiryTime: '2026-12-01T00:00:00Z',
      offerDetails: { basePlanId: 'monthly' },
    },
  ],
};

describe('Play purchase verification', () => {
  it('requires the purchasing account, product and a license-test receipt', () => {
    expect(() => readCoinReceipt('other', 'ycoin_500', coin)).toThrow();
    expect(() => readCoinReceipt(user, 'ycoin_1200', coin)).toThrow();
    expect(() =>
      readCoinReceipt(user, 'ycoin_500', {
        ...coin,
        testPurchaseContext: undefined,
      }),
    ).toThrow();
    expect(() =>
      readProReceipt(user, { ...sub, testPurchase: undefined }, now),
    ).toThrow();
  });

  it('isolates license-test receipts from real purchases on the live server', () => {
    expect(() => readCoinReceipt(user, 'ycoin_500', coin, false)).toThrow();
    expect(
      readCoinReceipt(
        user,
        'ycoin_500',
        { ...coin, testPurchaseContext: undefined },
        false,
      ).units,
    ).toBe(1);
    expect(() => readProReceipt(user, sub, now, false)).toThrow();
    expect(
      readProReceipt(user, { ...sub, testPurchase: undefined }, now, false)
        .state,
    ).toBe('active');
  });

  it.each([
    ['PURCHASED', 1, true],
    ['PENDING', 0, false],
    ['CANCELLED', 0, false],
  ])('delivers only paid coin units for %s', (state, units, finalize) => {
    expect(
      readCoinReceipt(user, 'ycoin_500', {
        ...coin,
        purchaseStateContext: { purchaseState: String(state) },
      }),
    ).toMatchObject({ units, finalize });
  });

  it('applies refunded quantity and never reconsumes an already consumed purchase', () => {
    expect(
      readCoinReceipt(user, 'ycoin_500', {
        ...coin,
        productLineItem: [
          {
            productId: 'ycoin_500',
            productOfferDetails: {
              quantity: 3,
              refundableQuantity: 2,
              consumptionState: 'CONSUMPTION_STATE_CONSUMED',
            },
          },
        ],
      }),
    ).toMatchObject({ units: 2, finalize: false });
  });

  it.each([
    ['ACTIVE', 'active'],
    ['IN_GRACE_PERIOD', 'active'],
    ['CANCELED', 'active'],
    ['PAUSED', 'revoked'],
    ['ON_HOLD', 'revoked'],
    ['EXPIRED', 'revoked'],
    ['PENDING', 'pending'],
  ])(
    'resolves subscription state %s against Play expiry',
    (playState, state) => {
      expect(
        readProReceipt(
          user,
          { ...sub, subscriptionState: 'SUBSCRIPTION_STATE_' + playState },
          now,
        ).state,
      ).toBe(state);
    },
  );

  it('honors the paid-through date after cancellation and the new expiry after renewal', () => {
    const after = Date.parse('2026-12-02T00:00:00Z');
    expect(
      readProReceipt(
        user,
        { ...sub, subscriptionState: 'SUBSCRIPTION_STATE_CANCELED' },
        after,
      ).state,
    ).toBe('revoked');
    expect(
      readProReceipt(
        user,
        {
          ...sub,
          lineItems: [
            { ...sub.lineItems[0], expiryTime: '2027-01-01T00:00:00Z' },
          ],
        },
        after,
      ).state,
    ).toBe('active');
  });
});
