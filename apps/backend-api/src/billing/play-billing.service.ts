import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Interval } from '@nestjs/schedule';
import { GoogleAuth, OAuth2Client } from 'google-auth-library';
import { createHash } from 'node:crypto';
import { SupabaseService } from '../supabase/supabase.service';
import {
  COIN_IDS,
  PRO,
  ProductReceipt,
  SubscriptionReceipt,
  readCoinReceipt,
  readProReceipt,
} from './play-receipt';

const API =
  'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.yudha.app.yudha_mobile/purchases';
const MINUTE = 60_000;

@Injectable()
export class PlayBillingService {
  private readonly log = new Logger(PlayBillingService.name);
  private readonly google = new GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/androidpublisher'],
  });
  private readonly pushIdentity = new OAuth2Client();
  private sweeping = false;

  constructor(
    private readonly db: SupabaseService,
    private readonly config: ConfigService,
  ) {}

  private allowed(user: string) {
    if (user === '00000000-0000-0000-0000-000000000001') return false;
    if (this.mode === 'live') return true;
    const users = this.config
      .get<string>('GOOGLE_PLAY_TEST_USER_IDS', '')
      .split(',')
      .map((id) => id.trim());
    return this.mode === 'test' && users.includes(user);
  }

  private get mode() {
    return this.config.get<string>('GOOGLE_PLAY_BILLING_MODE', 'off');
  }

  async availability(user: string) {
    if (!this.allowed(user)) return { enabled: false, skinAvailable: false };
    const { error: accountError } = await this.db
      .getClient()
      .from('google_play_accounts')
      .upsert(
        {
          user_id: user,
          account_hash: createHash('sha256').update(user).digest('hex'),
        },
        { onConflict: 'account_hash', ignoreDuplicates: true },
      );
    if (accountError)
      throw new ServiceUnavailableException('Akun belum siap untuk checkout.');
    const now = new Date().toISOString();
    const { data, error } = await this.db
      .getClient()
      .from('pro_entitlement_periods')
      .select('selected_skin_id')
      .eq('user_id', user)
      .eq('source', 'payment')
      .eq('status', 'active')
      .lte('starts_at', now)
      .gt('ends_at', now)
      .order('ends_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error)
      throw new ServiceUnavailableException('Data langganan belum tersedia.');
    return { enabled: true, skinAvailable: !!data && !data.selected_skin_id };
  }

  async claimSkin(user: string, skin: unknown) {
    if (!this.allowed(user)) throw new ForbiddenException();
    if (typeof skin !== 'string' || !skin || skin.length > 120)
      throw new BadRequestException();
    const { error } = await this.db
      .getClient()
      .rpc('claim_google_play_pro_skin', { p_user_id: user, p_skin: skin });
    if (error) throw new ConflictException('Skin ini belum dapat diklaim.');
    return { claimed: true };
  }

  async verify(user: string, product: unknown, token: unknown) {
    if (!this.allowed(user))
      throw new ForbiddenException('Checkout belum tersedia untuk akun ini.');
    if (
      typeof token !== 'string' ||
      !token.trim() ||
      token.length > 4096 ||
      typeof product !== 'string' ||
      ![PRO, ...COIN_IDS].includes(product)
    )
      throw new BadRequestException();
    return this.sync(user, product, token);
  }

  private async request<T>(
    path: string,
    method: 'GET' | 'POST' = 'GET',
  ): Promise<T> {
    try {
      const client = await this.google.getClient();
      return (
        await client.request<T>({ url: API + path, method, timeout: 10000 })
      ).data;
    } catch {
      // Publisher API errors can contain the purchase token in the request URL.
      throw new ServiceUnavailableException(
        'Verifikasi Google Play belum tersedia. Silakan coba lagi.',
      );
    }
  }

  async notification(auth: string | undefined, data: unknown) {
    const audience = this.config.get<string>('GOOGLE_PLAY_PUSH_AUDIENCE');
    const email = this.config.get<string>('GOOGLE_PLAY_PUSH_EMAIL');
    if (!audience || !email || !auth?.startsWith('Bearer '))
      throw new ForbiddenException();
    const ticket = await this.pushIdentity
      .verifyIdToken({ idToken: auth.slice(7), audience })
      .catch(() => {
        throw new ForbiddenException();
      });
    const identity = ticket.getPayload();
    if (!identity?.email_verified || identity.email !== email)
      throw new ForbiddenException();
    if (typeof data !== 'string' || data.length > 20000)
      throw new BadRequestException();
    let n: {
      packageName?: string;
      testNotification?: object;
      subscriptionNotification?: { purchaseToken?: string };
      oneTimeProductNotification?: { purchaseToken?: string };
      voidedPurchaseNotification?: {
        purchaseToken?: string;
        productType?: number;
      };
    };
    try {
      const parsed: unknown = JSON.parse(
        Buffer.from(data, 'base64').toString('utf8'),
      );
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new BadRequestException();
      }
      n = parsed as typeof n;
    } catch {
      throw new BadRequestException();
    }
    if (n?.packageName !== 'com.yudha.app.yudha_mobile' || n.testNotification)
      return;
    if (!['test', 'live'].includes(this.mode))
      throw new ServiceUnavailableException();
    const token =
      n.subscriptionNotification?.purchaseToken ??
      n.oneTimeProductNotification?.purchaseToken ??
      n.voidedPurchaseNotification?.purchaseToken;
    if (typeof token !== 'string' || !token.length || token.length > 4096)
      return;
    const client = this.db.getClient();
    const known = await client
      .from('google_play_receipts')
      .select('user_id,product_id')
      .eq('purchase_token', token)
      .maybeSingle();
    if (known.error) throw new ServiceUnavailableException();
    if (known.data) {
      await this.sync(known.data.user_id, known.data.product_id, token);
      return;
    }
    const path = '/tokens/' + encodeURIComponent(token);
    let account: string | undefined;
    let id: string | undefined;
    let test: object | undefined;
    if (
      n.subscriptionNotification ||
      n.voidedPurchaseNotification?.productType === 1
    ) {
      const sub = await this.request<SubscriptionReceipt>(
        '/subscriptionsv2' + path,
      );
      account = sub.externalAccountIdentifiers?.obfuscatedExternalAccountId;
      id = sub.lineItems?.find((item) => item.productId === PRO)?.productId;
      test = sub.testPurchase;
    } else {
      const purchase = await this.request<ProductReceipt>('/productsv2' + path);
      account = purchase.obfuscatedExternalAccountId;
      id = purchase.productLineItem?.find((item) =>
        COIN_IDS.includes(item.productId),
      )?.productId;
      test = purchase.testPurchaseContext;
    }
    if (!id || !account || Boolean(test) !== (this.mode === 'test')) return;
    const owner = await client
      .from('google_play_accounts')
      .select('user_id')
      .eq('account_hash', account)
      .maybeSingle();
    if (owner.error) throw new ServiceUnavailableException();
    if (owner.data) await this.sync(owner.data.user_id, id, token);
  }

  private async sync(user: string, id: string, token: string) {
    const verifiedAt = new Date();
    const path = '/tokens/' + encodeURIComponent(token);
    const receipt =
      id === PRO
        ? readProReceipt(
            user,
            await this.request<SubscriptionReceipt>('/subscriptionsv2' + path),
            verifiedAt.getTime(),
            this.mode === 'test',
          )
        : readCoinReceipt(
            user,
            id,
            await this.request<ProductReceipt>('/productsv2' + path),
            this.mode === 'test',
          );
    const { error } = await this.db
      .getClient()
      .rpc('apply_google_play_purchase', {
        p_user_id: user,
        p_token: token,
        p_product: id,
        p_verified_at: verifiedAt.toISOString(),
        p_units: receipt.units,
        p_start: receipt.start,
        p_end: receipt.end,
        p_state: receipt.state,
      });
    if (error)
      throw new ServiceUnavailableException(
        'Pembelian belum tersimpan. Silakan sinkronkan kembali.',
      );
    if (receipt.finalize) {
      const action =
        id === PRO
          ? '/subscriptions/' + id + path + ':acknowledge'
          : '/products/' + id + path + ':consume';
      await this.request(action, 'POST');
    }
    const delay =
      this.mode === 'test'
        ? id === PRO
          ? MINUTE
          : 15 * MINUTE
        : 24 * 60 * MINUTE;
    const next = new Date(
      Date.now() + (receipt.state === 'pending' ? MINUTE : delay),
    );
    await this.db
      .getClient()
      .from('google_play_receipts')
      .update({
        next_check_at: receipt.terminal ? null : next.toISOString(),
      })
      .eq('purchase_token', token)
      .eq('verified_at', verifiedAt.toISOString());
    return { state: receipt.state };
  }

  @Interval(MINUTE)
  async reconcile() {
    if (this.sweeping || !['live', 'test'].includes(this.mode)) return;
    this.sweeping = true;
    try {
      const client = this.db.getClient();
      const { data, error } = await client
        .from('google_play_receipts')
        .select('user_id,product_id,purchase_token,next_check_at,created_at')
        .lte('next_check_at', new Date().toISOString())
        .order('next_check_at')
        .limit(50);
      if (error) {
        this.log.warn('Play reconciliation queue unavailable');
        return;
      }
      for (const row of data ?? []) {
        try {
          await this.sync(row.user_id, row.product_id, row.purchase_token);
          // Older one-time purchases continue to receive voided-purchase notifications.
          if (
            row.product_id !== PRO &&
            Date.parse(row.created_at) < Date.now() - 32 * 24 * 60 * MINUTE
          ) {
            await client
              .from('google_play_receipts')
              .update({ next_check_at: null })
              .eq('purchase_token', row.purchase_token);
          }
        } catch {
          this.log.warn('Play receipt recheck deferred');
          await client
            .from('google_play_receipts')
            .update({
              next_check_at: new Date(Date.now() + 5 * MINUTE).toISOString(),
            })
            .eq('purchase_token', row.purchase_token)
            .eq('next_check_at', row.next_check_at!);
        }
      }
    } finally {
      this.sweeping = false;
    }
  }
}
