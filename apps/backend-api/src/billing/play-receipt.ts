import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { createHash } from 'node:crypto';

export const PRO = 'yudha_pro_monthly';
export const COIN_IDS = ['ycoin_500', 'ycoin_1200', 'ycoin_2800', 'ycoin_6800'];

export interface ProductReceipt {
  testPurchaseContext?: object;
  obfuscatedExternalAccountId?: string;
  purchaseStateContext?: { purchaseState?: string };
  productLineItem?: Array<{
    productId: string;
    productOfferDetails?: {
      quantity?: number;
      refundableQuantity?: number;
      consumptionState?: string;
    };
  }>;
}

export interface SubscriptionReceipt {
  testPurchase?: object;
  externalAccountIdentifiers?: { obfuscatedExternalAccountId?: string };
  subscriptionState?: string;
  acknowledgementState?: string;
  startTime?: string;
  lineItems?: Array<{
    productId: string;
    expiryTime?: string;
    offerDetails?: { basePlanId?: string };
  }>;
}

function checkAccount(
  userId: string,
  account: string | undefined,
  test: object | undefined,
  testMode: boolean,
) {
  const expected = createHash('sha256').update(userId).digest('hex');
  if (account !== expected || Boolean(test) !== testMode) {
    throw new ForbiddenException(
      'Akun pembeli atau lingkungan pembayaran tidak sesuai.',
    );
  }
}

export function readCoinReceipt(
  user: string,
  id: string,
  receipt: ProductReceipt,
  testMode = true,
) {
  checkAccount(
    user,
    receipt.obfuscatedExternalAccountId,
    receipt.testPurchaseContext,
    testMode,
  );
  const items = receipt.productLineItem ?? [];
  const state = receipt.purchaseStateContext?.purchaseState;
  if (
    !COIN_IDS.includes(id) ||
    items.length !== 1 ||
    items[0].productId !== id ||
    !['PURCHASED', 'PENDING', 'CANCELLED'].includes(state ?? '')
  ) {
    throw new BadRequestException('Bukti pembelian Y-Coin tidak sesuai.');
  }
  const offer = items[0].productOfferDetails;
  const quantity = offer?.quantity ?? 1;
  const units =
    state === 'PURCHASED' ? (offer?.refundableQuantity ?? quantity) : 0;
  if (!Number.isSafeInteger(units) || units < 0 || units > quantity) {
    throw new BadRequestException('Jumlah pembelian tidak valid.');
  }
  return {
    state: state === 'PENDING' ? 'pending' : units > 0 ? 'active' : 'revoked',
    units,
    start: null,
    end: null,
    terminal: state === 'CANCELLED',
    finalize:
      units > 0 && offer?.consumptionState !== 'CONSUMPTION_STATE_CONSUMED',
  };
}

export function readProReceipt(
  user: string,
  receipt: SubscriptionReceipt,
  now: number,
  testMode = true,
) {
  checkAccount(
    user,
    receipt.externalAccountIdentifiers?.obfuscatedExternalAccountId,
    receipt.testPurchase,
    testMode,
  );
  const line = receipt.lineItems?.find(
    (item) =>
      item.productId === PRO && item.offerDetails?.basePlanId === 'monthly',
  );
  if (!line) throw new BadRequestException('Paket langganan tidak sesuai.');
  const state = receipt.subscriptionState;
  const active =
    [
      'SUBSCRIPTION_STATE_ACTIVE',
      'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
      'SUBSCRIPTION_STATE_CANCELED',
    ].includes(state ?? '') && Date.parse(line.expiryTime ?? '') > now;
  if (active && !Number.isFinite(Date.parse(receipt.startTime ?? ''))) {
    throw new BadRequestException('Tanggal langganan tidak valid.');
  }
  return {
    state: active
      ? 'active'
      : state === 'SUBSCRIPTION_STATE_PENDING'
        ? 'pending'
        : 'revoked',
    units: 0,
    start: receipt.startTime ?? null,
    end: line.expiryTime ?? null,
    terminal:
      state === 'SUBSCRIPTION_STATE_EXPIRED' ||
      state === 'SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED',
    finalize:
      active &&
      receipt.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING',
  };
}
