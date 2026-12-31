import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { SupabaseAuthGuard } from './supabase-auth.guard';

describe('SupabaseAuthGuard', () => {
  let guard: SupabaseAuthGuard;
  let getUser: jest.Mock;

  beforeEach(() => {
    getUser = jest.fn();
    const supabaseService = {
      getClient: () => ({
        auth: { getUser },
      }),
    } as unknown as SupabaseService;
    guard = new SupabaseAuthGuard(supabaseService);
  });

  function createContext(authorization?: string) {
    const request: { headers: Record<string, string>; user?: unknown } = {
      headers: authorization === undefined ? {} : { authorization },
    };
    const context = {
      switchToHttp: () => ({
        getRequest: () => request,
      }),
    } as unknown as ExecutionContext;
    return { context, request };
  }

  it('rejects missing or non-Bearer Authorization headers', async () => {
    await expect(
      guard.canActivate(createContext().context),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      guard.canActivate(createContext('Basic abc').context),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      guard.canActivate(createContext('Bearer   ').context),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(getUser).not.toHaveBeenCalled();
  });

  it.each(['dev-token', 'dummy-token'])(
    'does not bypass authentication for %s',
    async (token) => {
      getUser.mockResolvedValue({
        data: { user: null },
        error: { message: 'invalid token' },
      });

      await expect(
        guard.canActivate(createContext(`Bearer ${token}`).context),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(getUser).toHaveBeenCalledWith(token);
    },
  );

  it('attaches the verified Supabase user for valid tokens', async () => {
    const user = { id: 'user-123', email: 'candidate@yudha.id' };
    getUser.mockResolvedValue({
      data: { user },
      error: null,
    });
    const { context, request } = createContext('Bearer valid-jwt');

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(getUser).toHaveBeenCalledWith('valid-jwt');
    expect(request.user).toEqual(user);
  });
});
