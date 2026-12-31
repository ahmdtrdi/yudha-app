import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { createClient } from '@supabase/supabase-js';
import { SupabaseService } from './supabase.service';

jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => ({ auth: {} })),
}));

describe('SupabaseService', () => {
  let service: SupabaseService;
  const createClientMock = createClient as jest.Mock;

  beforeEach(async () => {
    createClientMock.mockClear();
    createClientMock.mockImplementation(() => ({ auth: {} }));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SupabaseService,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'SUPABASE_URL') {
                return 'https://example.supabase.co';
              }
              if (key === 'SUPABASE_KEY') {
                return 'publishable-key';
              }
              if (key === 'SUPABASE_SERVICE_ROLE_KEY') {
                return 'service-role-key';
              }
              return undefined;
            }),
          },
        },
      ],
    }).compile();

    service = module.get<SupabaseService>(SupabaseService);
  });

  it('initializes the shared admin client with stateless auth options', () => {
    expect(service).toBeDefined();
    expect(createClientMock).toHaveBeenCalledTimes(1);
    expect(createClientMock).toHaveBeenCalledWith(
      'https://example.supabase.co',
      'service-role-key',
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      },
    );
  });

  it('creates isolated stateless auth clients using the publishable key', () => {
    const adminClient = service.getClient();
    const authClientA = service.createAuthClient();
    const authClientB = service.createAuthClient();

    expect(authClientA).not.toBe(adminClient);
    expect(authClientB).not.toBe(adminClient);
    expect(authClientA).not.toBe(authClientB);
    expect(createClientMock).toHaveBeenLastCalledWith(
      'https://example.supabase.co',
      'publishable-key',
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      },
    );
  });
});
