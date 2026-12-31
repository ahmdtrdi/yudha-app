import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { Database } from './database.types';

const STATELESS_CLIENT_OPTIONS = {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
} as const;

@Injectable()
export class SupabaseService {
  private readonly logger = new Logger(SupabaseService.name);
  private readonly supabaseUrl: string;
  private readonly authKey: string;
  private readonly supabase: SupabaseClient<Database>;

  constructor(private configService: ConfigService) {
    const supabaseUrl = this.configService.get<string>('SUPABASE_URL');
    const supabaseSecretKey =
      this.configService.get<string>('SUPABASE_SECRET_KEY') ??
      this.configService.get<string>('SUPABASE_SERVICE_ROLE_KEY');

    if (!supabaseUrl || !supabaseSecretKey) {
      this.logger.error('SUPABASE_URL or SUPABASE_SECRET_KEY is missing.');
      throw new Error('Missing Supabase backend credentials');
    }

    this.supabaseUrl = supabaseUrl;
    this.authKey =
      this.configService.get<string>('SUPABASE_KEY') ??
      this.configService.get<string>('SUPABASE_PUBLISHABLE_KEY') ??
      this.configService.get<string>('SUPABASE_ANON_KEY') ??
      supabaseSecretKey;

    this.supabase = createClient<Database>(
      this.supabaseUrl,
      supabaseSecretKey,
      STATELESS_CLIENT_OPTIONS,
    );
    this.logger.log('Supabase client initialized.');
  }

  /**
   * Shared stateless service-role client for server-authoritative database and
   * admin operations. Never call session-mutating auth methods (e.g. signIn,
   * signUp) on this client; use createAuthClient() instead.
   */
  getClient(): SupabaseClient<Database> {
    return this.supabase;
  }

  /**
   * Creates an isolated, stateless Supabase client for user auth flows
   * (register/login) so user sessions never mutate the shared admin singleton.
   */
  createAuthClient(): SupabaseClient<Database> {
    return createClient<Database>(
      this.supabaseUrl,
      this.authKey,
      STATELESS_CLIENT_OPTIONS,
    );
  }
}
