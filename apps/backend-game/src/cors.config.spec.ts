import type { IncomingMessage } from 'node:http';
import {
  allowWebSocketRequest,
  isCorsOriginAllowed,
  parseCorsAllowedOrigins,
} from './cors.config';

describe('cors.config', () => {
  const previousOrigins = process.env.CORS_ALLOWED_ORIGINS;
  const previousNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (previousOrigins === undefined) {
      delete process.env.CORS_ALLOWED_ORIGINS;
    } else {
      process.env.CORS_ALLOWED_ORIGINS = previousOrigins;
    }
    if (previousNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it('parses comma-separated CORS_ALLOWED_ORIGINS values', () => {
    expect(
      parseCorsAllowedOrigins(' https://yudha.app , http://localhost:8080 , '),
    ).toEqual(['https://yudha.app', 'http://localhost:8080']);
    expect(parseCorsAllowedOrigins(undefined)).toEqual([]);
  });

  it('allows missing Origin headers for native mobile and server clients', () => {
    expect(
      isCorsOriginAllowed(undefined, {
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://yudha.app',
      }),
    ).toBe(true);
  });

  it('enforces configured CORS_ALLOWED_ORIGINS strictly', () => {
    const env = {
      NODE_ENV: 'development',
      CORS_ALLOWED_ORIGINS: 'https://yudha.app,http://localhost:8080',
    };
    expect(isCorsOriginAllowed('https://yudha.app', env)).toBe(true);
    expect(isCorsOriginAllowed('http://localhost:8080', env)).toBe(true);
    expect(isCorsOriginAllowed('https://evil.example', env)).toBe(false);
  });

  it('fails closed in production when CORS_ALLOWED_ORIGINS is unset', () => {
    expect(
      isCorsOriginAllowed('https://evil.example', { NODE_ENV: 'production' }),
    ).toBe(false);
    expect(
      isCorsOriginAllowed('http://localhost:8080', { NODE_ENV: 'development' }),
    ).toBe(true);
  });

  it('rejects unauthorized origins in allowWebSocketRequest', () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://yudha.app';
    const allowCallback = jest.fn();
    const denyCallback = jest.fn();

    allowWebSocketRequest(
      { headers: { origin: 'https://yudha.app' } } as IncomingMessage,
      allowCallback,
    );
    allowWebSocketRequest(
      { headers: { origin: 'https://evil.example' } } as IncomingMessage,
      denyCallback,
    );

    expect(allowCallback).toHaveBeenCalledWith(null, true);
    expect(denyCallback).toHaveBeenCalledWith(
      'Origin not allowed by CORS.',
      false,
    );
  });
});
