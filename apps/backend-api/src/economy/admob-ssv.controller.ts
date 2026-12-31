import { Controller, Get, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AdMobSsvVerifier } from './admob-ssv-verifier';
import { EconomyService } from './economy.service';

/**
 * Direct Google AdMob Server-Side Verification (SSV) callback endpoint.
 * Authenticated cryptographically by Google's ECDSA signature on the raw query
 * string rather than a user bearer JWT.
 */
@Controller('economy/ad-rewards/admob')
export class AdMobSsvController {
  constructor(
    private readonly verifier: AdMobSsvVerifier,
    private readonly economy: EconomyService,
  ) {}

  @Get('ssv')
  async handleCallback(@Req() req: Request) {
    const rawUrl = req.originalUrl ?? req.url ?? '';
    const verified = await this.verifier.verifyCallbackQuery(rawUrl);
    return this.economy.applyVerifiedAdMobSsv(verified);
  }
}
