import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { GetUser } from '../auth/decorators/get-user.decorator';
import { SupabaseAuthGuard } from '../auth/guards/supabase-auth.guard';
import { PlayBillingService } from './play-billing.service';

@Controller('billing/google-play')
@UseGuards(SupabaseAuthGuard)
export class PlayBillingController {
  constructor(private readonly billing: PlayBillingService) {}

  @Get()
  availability(@GetUser() user: { id: string }) {
    return this.billing.availability(user.id);
  }

  @Post('verify')
  verify(
    @GetUser() user: { id: string },
    @Body() body: { productId?: unknown; token?: unknown },
  ) {
    return this.billing.verify(user.id, body?.productId, body?.token);
  }

  @Post('skin')
  skin(@GetUser() user: { id: string }, @Body() body: { skinId?: unknown }) {
    return this.billing.claimSkin(user.id, body?.skinId);
  }
}
