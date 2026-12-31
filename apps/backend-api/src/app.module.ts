import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { InterviewModule } from './interview/interview.module';
import { SupabaseModule } from './supabase/supabase.module';
import { ProfileModule } from './profile/profile.module';
import { AuthModule } from './auth/auth.module';
import { LeaderboardModule } from './leaderboard/leaderboard.module';
import { PracticeModule } from './practice/practice.module';
import { MatchesModule } from './matches/matches.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { StoreModule } from './store/store.module';
import { LobbyModule } from './lobby/lobby.module';
import { NotificationsModule } from './notifications/notifications.module';
import { SoloModule } from './solo/solo.module';
import { LearningModule } from './learning/learning.module';
import { PvpAnalyticsModule } from './pvp-analytics/pvp-analytics.module';
import { EconomyModule } from './economy/economy.module';
import { ProModule } from './pro/pro.module';

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['apps/backend-api/.env', '.env'],
    }),
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => [
        {
          ttl: positiveInt(config.get<string>('THROTTLE_TTL_MS'), 60_000),
          limit: positiveInt(config.get<string>('THROTTLE_LIMIT'), 120),
        },
      ],
    }),
    ScheduleModule.forRoot(),
    SupabaseModule,
    AuthModule,
    ProfileModule,
    LeaderboardModule,
    PracticeModule,
    SoloModule,
    InterviewModule,
    MatchesModule,
    AnalyticsModule,
    EconomyModule,
    ProModule,
    StoreModule,
    LobbyModule,
    NotificationsModule,
    LearningModule,
    PvpAnalyticsModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
