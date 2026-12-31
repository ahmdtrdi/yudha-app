# Production SMTP & Supabase Auth URL Configuration

> **Note:** Local `infra/supabase/config.toml` only affects `supabase start` in local dev. All production Auth & SMTP settings below must be applied in the **hosted Supabase Dashboard** for your production project.

## 1. Custom Production SMTP (Authentication → SMTP Settings)

Supabase's built-in email service is severely rate-limited (2 emails/hour) and not suitable for production sign-ups or password resets.

1. Choose a production transactional email provider (e.g., **Resend**, **Postmark**, **AWS SES**, or **SendGrid**) and verify your sending domain (e.g., `yudha.id` or `mail.yudha.id`).
2. Configure DNS records on your domain:
   - **SPF** (`TXT`)
   - **DKIM** (`CNAME` / `TXT` per provider)
   - **DMARC** (`TXT` on `_dmarc.<domain>`, e.g., `v=DMARC1; p=quarantine; rua=mailto:dmarc@<domain>`)
3. In **Supabase Dashboard → Project Settings → Authentication → SMTP Settings**:
   - Enable **Custom SMTP**
   - **Sender email**: `no-reply@<your-verified-domain>`
   - **Sender name**: `YUDHA`
   - **Host / Port**: provider SMTP host (typically port `587` STARTTLS or `465` TLS)
   - **Username / Password**: provider SMTP credentials / API key (never commit secrets to Git)
   - **Minimum interval per user**: `60` seconds (recommended to prevent email bombing)

## 2. Production Auth URLs (Authentication → URL Configuration)

In **Supabase Dashboard → Authentication → URL Configuration**:

1. **Site URL**: Set to your production HTTPS app origin (e.g., `https://app.yudha.id`). Do **not** leave `http://localhost:3000` or `http://127.0.0.1:3000` in production.
2. **Redirect URLs** (exact allowlist — remove all `localhost` / `127.0.0.1` entries from the production project):
   - Android deep link (must match `AndroidManifest.xml`):
     - `com.yudha.app://reset-callback/`
   - Production web password reset route:
     - `https://<your-production-web-domain>/reset-password`
   - Keep `http://localhost:*/reset-password` only in your **staging/dev** Supabase project.

## 3. Auth Security Policies (Authentication → Providers / Rate Limits)

- **Email confirmations**: Enable **Confirm email** in production once Custom SMTP is verified.
- **Password strength**: Set minimum length to at least `8` characters (`minimum_password_length`) and enable leaked-password protection if available on your plan.
- **Anonymous sign-ins**: Keep **disabled**.
- **Manual account linking**: Keep **disabled**.
- **Auth Rate Limits**: After enabling Custom SMTP, raise the email rate limit from the default `2/hour` to match expected onboarding traffic (e.g., `100–300/hour`) while keeping sign-in/sign-up IP limits tight (`30` per 5 min).

## 4. Verification Checklist

1. Trigger a **signup confirmation** email from a real test address → verify inbox delivery (not spam), SPF/DKIM pass in raw headers, and redirect to the production URL.
2. Trigger a **password reset** from Android:
   - Request reset → tap link while app is closed and while app is open → verify `com.yudha.app://reset-callback/` opens the reset screen, old password is rejected, new password succeeds.
3. Verify an unlisted redirect URL (e.g., `https://evil.example`) is rejected by Supabase Auth and falls back to **Site URL**.
4. Confirm `infra/supabase/migrations/20261231090000_disable_beta_welcome_rewards.sql` and `infra/supabase/migrations/20261231100000_harden_rls_and_grants.sql` have been applied and verify `select enabled from public.beta_welcome_campaigns where id = 'beta-welcome-v1';` returns `false`.
