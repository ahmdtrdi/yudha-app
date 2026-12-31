import { Body, Controller, Headers, HttpCode, Post } from '@nestjs/common';
import { PlayBillingService } from './play-billing.service';

@Controller('billing/google-play/notifications')
export class PlayNotificationsController {
  constructor(private readonly billing: PlayBillingService) {}

  @Post()
  @HttpCode(204)
  async receive(
    @Headers('authorization') auth: string | undefined,
    @Body() body: { message?: { data?: unknown } },
  ) {
    await this.billing.notification(auth, body?.message?.data);
  }
}
