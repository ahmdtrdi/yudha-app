import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ConfigModule } from '@nestjs/config';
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
import { ScheduleModule } from '@nestjs/schedule';
import { NotificationsModule } from './notifications/notifications.module';
import { SoloModule } from './solo/solo.module';
import { LearningModule } from './learning/learning.module';
import { PvpAnalyticsModule } from './pvp-analytics/pvp-analytics.module';
import { EconomyModule } from './economy/economy.module';
import { ProModule } from './pro/pro.module';
import { PlayBillingController } from './billing/play-billing.controller';
import { PlayBillingService } from './billing/play-billing.service';
import { PlayNotificationsController } from './billing/play-notifications.controller';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['apps/backend-api/.env', '.env'],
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
  controllers: [
    AppController,
    PlayBillingController,
    PlayNotificationsController,
  ],
  providers: [AppService, PlayBillingService],
})
export class AppModule {}
