import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createVerify } from 'node:crypto';
import type { AdRewardVerifier, VerifiedAdReward } from './economy.types';

const DEFAULT_KEYS_URL =
  'https://www.gstatic.com/admob/reward/verifier-keys.json';
const KEY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const KEY_FETCH_TIMEOUT_MS = 5_000;
const MAX_FUTURE_SKEW_MS = 60_000;

interface AdMobVerifierKey {
  keyId: number;
  pem: string;
}

interface AdMobVerifierKeyResponse {
  keys?: Array<{ keyId?: unknown; pem?: unknown }>;
}

export interface VerifiedAdMobSsvCallback extends VerifiedAdReward {
  userId: string;
  rewardType: 'energy' | 'y_coin';
  placementId: string;
  adUnit: string | null;
}

@Injectable()
export class AdMobSsvVerifier implements AdRewardVerifier {
  private readonly logger = new Logger(AdMobSsvVerifier.name);
  private cachedKeys = new Map<number, string>();
  private cacheExpiresAt = 0;

  constructor(private readonly config: ConfigService) {}

  isEnabled(): boolean {
    return (
      this.config
        .get<string>('ADMOB_SSV_ENABLED', 'false')
        .trim()
        .toLowerCase() === 'true'
    );
  }

  async verify(input: {
    userId: string;
    rewardType: 'energy' | 'y_coin';
    placementId: string;
    proofToken: string;
  }): Promise<VerifiedAdReward> {
    const parsed = await this.verifyRawQuery(input.proofToken, {
      expectedUserId: input.userId,
      expectedRewardType: input.rewardType,
      expectedPlacementId: input.placementId,
    });
    return {
      provider: parsed.provider,
      providerTransactionId: parsed.providerTransactionId,
    };
  }

  async verifyCallbackQuery(
    rawQueryOrUrl: string,
  ): Promise<VerifiedAdMobSsvCallback> {
    return this.verifyRawQuery(rawQueryOrUrl, {});
  }

  private async verifyRawQuery(
    rawQueryOrUrl: string,
    expectations: {
      expectedUserId?: string;
      expectedRewardType?: 'energy' | 'y_coin';
      expectedPlacementId?: string;
    },
  ): Promise<VerifiedAdMobSsvCallback> {
    if (!this.isEnabled()) {
      throw new ForbiddenException(
        'FEATURE_DISABLED: Rewarded-ad verification is not configured.',
      );
    }

    const query = this.extractRawQuery(rawQueryOrUrl);
    const sigMarker = '&signature=';
    const sigIndex = query.indexOf(sigMarker);
    if (sigIndex <= 0) {
      throw new BadRequestException(
        'AD_VERIFICATION_FAILED: Missing AdMob SSV signature payload.',
      );
    }

    const signedContent = query.slice(0, sigIndex);
    const params = new URLSearchParams(query);
    const signatureRaw = params.get('signature')?.trim() ?? '';
    const keyIdRaw = params.get('key_id')?.trim() ?? '';
    const transactionId = params.get('transaction_id')?.trim() ?? '';
    const userId = params.get('user_id')?.trim() ?? '';
    const adUnit = params.get('ad_unit')?.trim() || null;
    const rewardItem = params.get('reward_item')?.trim() ?? '';
    const customData = params.get('custom_data')?.trim() ?? '';
    const timestampRaw = params.get('timestamp')?.trim() ?? '';

    const keyId = Number(keyIdRaw);
    if (
      !signatureRaw ||
      !Number.isSafeInteger(keyId) ||
      keyId <= 0 ||
      !transactionId ||
      transactionId.length > 200
    ) {
      throw new BadRequestException(
        'AD_VERIFICATION_FAILED: Incomplete AdMob SSV parameters.',
      );
    }

    if (!userId) {
      throw new BadRequestException(
        'AD_VERIFICATION_FAILED: Missing user_id in AdMob SSV payload.',
      );
    }
    if (expectations.expectedUserId && userId !== expectations.expectedUserId) {
      throw new BadRequestException(
        'AD_VERIFICATION_FAILED: AdMob SSV user_id mismatch.',
      );
    }

    this.validateAdUnit(adUnit);
    this.validateTimestamp(timestampRaw);

    const pem = await this.resolvePublicKey(keyId);
    const signatureBuffer = this.decodeBase64Url(signatureRaw);
    const verifier = createVerify('SHA256');
    verifier.update(signedContent, 'utf8');
    verifier.end();

    let valid = false;
    try {
      valid = verifier.verify(pem, signatureBuffer);
    } catch {
      valid = false;
    }
    if (!valid) {
      throw new BadRequestException(
        'AD_VERIFICATION_FAILED: Invalid AdMob SSV signature.',
      );
    }

    const customMeta = this.parseCustomData(customData);
    const resolvedRewardType =
      expectations.expectedRewardType ??
      customMeta.rewardType ??
      this.normalizeRewardType(rewardItem);
    if (!resolvedRewardType) {
      throw new BadRequestException(
        'AD_VERIFICATION_FAILED: Unsupported reward_item in AdMob SSV payload.',
      );
    }
    if (
      expectations.expectedRewardType &&
      customMeta.rewardType &&
      customMeta.rewardType !== expectations.expectedRewardType
    ) {
      throw new BadRequestException(
        'AD_VERIFICATION_FAILED: AdMob SSV reward type mismatch.',
      );
    }

    const resolvedPlacementId =
      expectations.expectedPlacementId ??
      customMeta.placementId ??
      adUnit ??
      'admob-rewarded';
    if (
      expectations.expectedPlacementId &&
      customMeta.placementId &&
      customMeta.placementId !== expectations.expectedPlacementId
    ) {
      throw new BadRequestException(
        'AD_VERIFICATION_FAILED: AdMob SSV placement mismatch.',
      );
    }

    return {
      provider: 'admob_ssv',
      providerTransactionId: transactionId,
      userId,
      rewardType: resolvedRewardType,
      placementId: resolvedPlacementId,
      adUnit,
    };
  }

  private extractRawQuery(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new BadRequestException(
        'AD_VERIFICATION_FAILED: Empty AdMob SSV payload.',
      );
    }
    const qIndex = trimmed.indexOf('?');
    if (qIndex >= 0) {
      return trimmed.slice(qIndex + 1);
    }
    return trimmed;
  }

  private validateAdUnit(adUnit: string | null) {
    const rawAllowlist = this.config.get<string>(
      'ADMOB_REWARDED_AD_UNIT_IDS',
      '',
    );
    const allowed = rawAllowlist
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (allowed.length > 0 && (!adUnit || !allowed.includes(adUnit))) {
      throw new BadRequestException(
        'AD_VERIFICATION_FAILED: Disallowed AdMob ad_unit.',
      );
    }
  }

  private validateTimestamp(raw: string) {
    if (!raw) return;
    const numeric = Number(raw);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      throw new BadRequestException(
        'AD_VERIFICATION_FAILED: Invalid AdMob SSV timestamp.',
      );
    }
    const tsMs = numeric > 1e12 ? numeric : numeric * 1000;
    const maxAgeSeconds = Number.parseInt(
      this.config.get<string>('ADMOB_SSV_MAX_AGE_SECONDS', '600'),
      10,
    );
    const maxAgeMs =
      Number.isFinite(maxAgeSeconds) && maxAgeSeconds > 0
        ? maxAgeSeconds * 1000
        : 600_000;
    const now = Date.now();
    if (tsMs < now - maxAgeMs || tsMs > now + MAX_FUTURE_SKEW_MS) {
      throw new BadRequestException(
        'AD_VERIFICATION_FAILED: Expired or skewed AdMob SSV timestamp.',
      );
    }
  }

  private async resolvePublicKey(keyId: number): Promise<string> {
    const now = Date.now();
    if (now < this.cacheExpiresAt) {
      const hit = this.cachedKeys.get(keyId);
      if (hit) return hit;
    }

    await this.refreshKeys();
    const key = this.cachedKeys.get(keyId);
    if (!key) {
      throw new BadRequestException(
        'AD_VERIFICATION_FAILED: Unknown AdMob SSV key_id.',
      );
    }
    return key;
  }

  private async refreshKeys(): Promise<void> {
    const url =
      this.config.get<string>('ADMOB_SSV_KEYS_URL')?.trim() || DEFAULT_KEYS_URL;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), KEY_FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const body = (await response.json()) as AdMobVerifierKeyResponse;
      const keys = this.parseKeyList(body);
      if (keys.length === 0) {
        throw new Error('No valid AdMob verifier keys found.');
      }
      const next = new Map<number, string>();
      for (const entry of keys) {
        next.set(entry.keyId, entry.pem);
      }
      this.cachedKeys = next;
      this.cacheExpiresAt = Date.now() + KEY_CACHE_TTL_MS;
    } catch (error) {
      this.logger.warn(
        `Failed to fetch AdMob SSV verifier keys: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw new ServiceUnavailableException(
        'AdMob verification keys are temporarily unavailable.',
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  private parseKeyList(body: AdMobVerifierKeyResponse): AdMobVerifierKey[] {
    if (!body || !Array.isArray(body.keys)) return [];
    const results: AdMobVerifierKey[] = [];
    for (const item of body.keys) {
      if (
        typeof item?.keyId === 'number' &&
        Number.isSafeInteger(item.keyId) &&
        typeof item?.pem === 'string' &&
        item.pem.includes('BEGIN PUBLIC KEY')
      ) {
        results.push({ keyId: item.keyId, pem: item.pem });
      }
    }
    return results;
  }

  private decodeBase64Url(value: string): Buffer {
    const standard = value.replace(/-/g, '+').replace(/_/g, '/');
    const padLength = (4 - (standard.length % 4)) % 4;
    return Buffer.from(standard + '='.repeat(padLength), 'base64');
  }

  private parseCustomData(raw: string): {
    rewardType?: 'energy' | 'y_coin';
    placementId?: string;
  } {
    if (!raw) return {};
    const direct = this.normalizeRewardType(raw);
    if (direct) return { rewardType: direct };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {};
      }
      const record = parsed as Record<string, unknown>;
      return {
        rewardType:
          typeof record.rewardType === 'string'
            ? (this.normalizeRewardType(record.rewardType) ?? undefined)
            : undefined,
        placementId:
          typeof record.placementId === 'string' && record.placementId.trim()
            ? record.placementId.trim()
            : undefined,
      };
    } catch {
      return {};
    }
  }

  private normalizeRewardType(value: string): 'energy' | 'y_coin' | null {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'energy') return 'energy';
    if (
      normalized === 'y_coin' ||
      normalized === 'ycoin' ||
      normalized === 'coins'
    ) {
      return 'y_coin';
    }
    return null;
  }
}
