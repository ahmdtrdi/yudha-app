export function parseCorsAllowedOrigins(
  raw = process.env.CORS_ALLOWED_ORIGINS,
): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function isCorsOriginAllowed(
  origin: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!origin) return true;
  const allowedOrigins = parseCorsAllowedOrigins(env.CORS_ALLOWED_ORIGINS);
  if (allowedOrigins.length > 0) {
    return allowedOrigins.includes(origin);
  }
  return env.NODE_ENV !== 'production';
}

export function createHttpCorsOptions(env: NodeJS.ProcessEnv = process.env) {
  return {
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      callback(null, isCorsOriginAllowed(origin, env));
    },
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['authorization', 'content-type', 'x-request-id'],
  };
}

export const websocketCorsOptions = {
  origin: (
    origin: string | undefined,
    callback: (err: Error | null, allow?: boolean) => void,
  ) => {
    callback(null, isCorsOriginAllowed(origin));
  },
};
