import { Module } from '@nestjs/common';
import { SupabaseModule } from '../supabase/supabase.module';
import { AdMobSsvController } from './admob-ssv.controller';
import { AdMobSsvVerifier } from './admob-ssv-verifier';
import { DisabledAdRewardVerifier } from './disabled-ad-reward-verifier';
import { EconomyController } from './economy.controller';
import { EconomyService } from './economy.service';
import { AD_REWARD_VERIFIER } from './economy.types';

@Module({
  imports: [SupabaseModule],
  controllers: [EconomyController, AdMobSsvController],
  providers: [
    EconomyService,
    DisabledAdRewardVerifier,
    AdMobSsvVerifier,
    {
      provide: AD_REWARD_VERIFIER,
      useExisting: AdMobSsvVerifier,
    },
  ],
  exports: [EconomyService],
})
export class EconomyModule {}
