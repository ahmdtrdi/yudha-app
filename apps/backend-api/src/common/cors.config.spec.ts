import {
  createHttpCorsOptions,
  isCorsOriginAllowed,
  parseCorsAllowedOrigins,
} from './cors.config';

describe('cors.config', () => {
  it('parses comma-separated CORS_ALLOWED_ORIGINS values', () => {
    expect(
      parseCorsAllowedOrigins(
        ' https://app.yudha.id , https://admin.yudha.id , ',
      ),
    ).toEqual(['https://app.yudha.id', 'https://admin.yudha.id']);
    expect(parseCorsAllowedOrigins(undefined)).toEqual([]);
  });

  it('allows non-browser requests without an Origin header', () => {
    expect(
      isCorsOriginAllowed(undefined, {
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.yudha.id',
      }),
    ).toBe(true);
    expect(isCorsOriginAllowed(undefined, { NODE_ENV: 'production' })).toBe(
      true,
    );
  });

  it('enforces explicit allowlist whenever CORS_ALLOWED_ORIGINS is configured', () => {
    const env = {
      NODE_ENV: 'development',
      CORS_ALLOWED_ORIGINS: 'https://app.yudha.id,http://localhost:8080',
    };
    expect(isCorsOriginAllowed('https://app.yudha.id', env)).toBe(true);
    expect(isCorsOriginAllowed('http://localhost:8080', env)).toBe(true);
    expect(isCorsOriginAllowed('https://evil.example', env)).toBe(false);
  });

  it('denies browser origins in production when CORS_ALLOWED_ORIGINS is unset', () => {
    expect(
      isCorsOriginAllowed('https://evil.example', { NODE_ENV: 'production' }),
    ).toBe(false);
    expect(
      isCorsOriginAllowed('http://localhost:8080', {
        NODE_ENV: 'development',
      }),
    ).toBe(true);
  });

  it('builds NestJS HTTP CORS options that delegate to isCorsOriginAllowed', () => {
    const options = createHttpCorsOptions({
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.yudha.id',
    });
    const callback = jest.fn();

    options.origin('https://app.yudha.id', callback);
    expect(callback).toHaveBeenLastCalledWith(null, true);

    options.origin('https://evil.example', callback);
    expect(callback).toHaveBeenLastCalledWith(null, false);
  });
});
