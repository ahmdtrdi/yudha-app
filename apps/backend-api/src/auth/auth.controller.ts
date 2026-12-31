import { Body, Controller, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  AuthService,
  type LoginPayload,
  type RegisterPayload,
} from './auth.service';

@Controller('auth')
@Throttle({ default: { ttl: 60_000, limit: 10 } })
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('register')
  register(@Body() payload: RegisterPayload) {
    return this.authService.register(payload);
  }

  @Post('login')
  login(@Body() payload: LoginPayload) {
    return this.authService.login(payload);
  }
}
