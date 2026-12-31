import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { AdMobSsvVerifier } from './admob-ssv-verifier';

function generateTestKeyPair() {
  return generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function signSsvParams(
  params: Record<string, string>,
  privateKeyPem: string,
  keyId: number,
): string {
  const baseQuery = Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');
  const signer = createSign('SHA256');
  signer.update(baseQuery, 'utf8');
  signer.end();
  const signature = signer
    .sign(privateKeyPem)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  return `${baseQuery}&signature=${signature}&key_id=${keyId}`;
}

describe('AdMobSsvVerifier', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  function createVerifier(overrides: Record<string, string> = {}) {
    const config = new ConfigService({
      ADMOB_SSV_ENABLED: 'true',
      ADMOB_REWARDED_AD_UNIT_IDS: 'ca-app-pub-123/energy,ca-app-pub-123/coin',
      ADMOB_SSV_MAX_AGE_SECONDS: '600',
      ...overrides,
    });
    return new AdMobSsvVerifier(config);
  }

  it('throws FEATURE_DISABLED when ADMOB_SSV_ENABLED is false', async () => {
    const verifier = createVerifier({ ADMOB_SSV_ENABLED: 'false' });
    await expect(
      verifier.verify({
        userId: 'user-1',
        rewardType: 'energy',
        placementId: 'post-match',
        proofToken: 'transaction_id=tx-1&signature=abc&key_id=1',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('verifies a valid ECDSA-signed AdMob SSV proof token', async () => {
    const { publicKey, privateKey } = generateTestKeyPair();
    const keyId = 3335741209;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ keys: [{ keyId, pem: publicKey }] }),
    }) as unknown as typeof fetch;

    const query = signSsvParams(
      {
        ad_network: '5450213213286189855',
        ad_unit: 'ca-app-pub-123/energy',
        custom_data: JSON.stringify({
          rewardType: 'energy',
          placementId: 'post-match',
        }),
        reward_amount: '2',
        reward_item: 'energy',
        timestamp: String(Date.now()),
        transaction_id: 'admob-tx-001',
        user_id: 'user-1',
      },
      privateKey,
      keyId,
    );

    const verifier = createVerifier();
    const result = await verifier.verify({
      userId: 'user-1',
      rewardType: 'energy',
      placementId: 'post-match',
      proofToken: query,
    });

    expect(result).toEqual({
      provider: 'admob_ssv',
      providerTransactionId: 'admob-tx-001',
    });

    // Also verifies direct callback URL parsing and reuses cached keys
    const callbackResult = await verifier.verifyCallbackQuery(
      `/economy/ad-rewards/admob/ssv?${query}`,
    );
    expect(callbackResult).toMatchObject({
      provider: 'admob_ssv',
      providerTransactionId: 'admob-tx-001',
      userId: 'user-1',
      rewardType: 'energy',
      placementId: 'post-match',
    });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects tampered payloads, user mismatches, disallowed ad units, and expired timestamps', async () => {
    const { publicKey, privateKey } = generateTestKeyPair();
    const keyId = 42;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ keys: [{ keyId, pem: publicKey }] }),
    }) as unknown as typeof fetch;

    const verifier = createVerifier();
    const validQuery = signSsvParams(
      {
        ad_unit: 'ca-app-pub-123/energy',
        reward_item: 'energy',
        timestamp: String(Date.now()),
        transaction_id: 'tx-tamper',
        user_id: 'user-1',
      },
      privateKey,
      keyId,
    );

    // Tampered transaction_id after signing
    await expect(
      verifier.verify({
        userId: 'user-1',
        rewardType: 'energy',
        placementId: 'p1',
        proofToken: validQuery.replace('tx-tamper', 'tx-forged'),
      }),
    ).rejects.toThrow(BadRequestException);

    // User mismatch
    await expect(
      verifier.verify({
        userId: 'other-user',
        rewardType: 'energy',
        placementId: 'p1',
        proofToken: validQuery,
      }),
    ).rejects.toThrow(BadRequestException);

    // Disallowed ad unit
    const badUnitQuery = signSsvParams(
      {
        ad_unit: 'ca-app-pub-999/other',
        reward_item: 'energy',
        timestamp: String(Date.now()),
        transaction_id: 'tx-unit',
        user_id: 'user-1',
      },
      privateKey,
      keyId,
    );
    await expect(
      verifier.verify({
        userId: 'user-1',
        rewardType: 'energy',
        placementId: 'p1',
        proofToken: badUnitQuery,
      }),
    ).rejects.toThrow(BadRequestException);

    // Expired timestamp
    const expiredQuery = signSsvParams(
      {
        ad_unit: 'ca-app-pub-123/energy',
        reward_item: 'energy',
        timestamp: String(Date.now() - 3600_000),
        transaction_id: 'tx-old',
        user_id: 'user-1',
      },
      privateKey,
      keyId,
    );
    await expect(
      verifier.verify({
        userId: 'user-1',
        rewardType: 'energy',
        placementId: 'p1',
        proofToken: expiredQuery,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('refreshes verifier keys when a rotated key_id is encountered', async () => {
    const key1 = generateTestKeyPair();
    const key2 = generateTestKeyPair();
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({ keys: [{ keyId: 100, pem: key1.publicKey }] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            keys: [
              { keyId: 100, pem: key1.publicKey },
              { keyId: 200, pem: key2.publicKey },
            ],
          }),
      }) as unknown as typeof fetch;

    const verifier = createVerifier();
    const q1 = signSsvParams(
      {
        ad_unit: 'ca-app-pub-123/coin',
        reward_item: 'y_coin',
        timestamp: String(Date.now()),
        transaction_id: 'tx-k1',
        user_id: 'user-1',
      },
      key1.privateKey,
      100,
    );
    const q2 = signSsvParams(
      {
        ad_unit: 'ca-app-pub-123/coin',
        reward_item: 'y_coin',
        timestamp: String(Date.now()),
        transaction_id: 'tx-k2',
        user_id: 'user-1',
      },
      key2.privateKey,
      200,
    );

    expect(
      (
        await verifier.verify({
          userId: 'user-1',
          rewardType: 'y_coin',
          placementId: 'shop',
          proofToken: q1,
        })
      ).providerTransactionId,
    ).toBe('tx-k1');

    expect(
      (
        await verifier.verify({
          userId: 'user-1',
          rewardType: 'y_coin',
          placementId: 'shop',
          proofToken: q2,
        })
      ).providerTransactionId,
    ).toBe('tx-k2');

    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('throws ServiceUnavailableException when Google key endpoint fails', async () => {
    const { privateKey } = generateTestKeyPair();
    global.fetch = jest
      .fn()
      .mockResolvedValue({ ok: false, status: 503 }) as unknown as typeof fetch;

    const verifier = createVerifier();
    const query = signSsvParams(
      {
        ad_unit: 'ca-app-pub-123/energy',
        reward_item: 'energy',
        timestamp: String(Date.now()),
        transaction_id: 'tx-down',
        user_id: 'user-1',
      },
      privateKey,
      123,
    );

    await expect(
      verifier.verify({
        userId: 'user-1',
        rewardType: 'energy',
        placementId: 'p1',
        proofToken: query,
      }),
    ).rejects.toThrow(ServiceUnavailableException);
  });
});
