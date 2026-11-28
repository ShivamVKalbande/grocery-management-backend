import dotenv from 'dotenv';
// Under test, configuration comes ONLY from .env.test (loaded by tests/env.setup.ts). Never also read .env:
// any setting missing from .env.test would silently be filled in from your real development config.
if (process.env.NODE_ENV !== 'test') dotenv.config();

function required(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required env var: ${key}`);
  }
  return value;
}

export const env = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  port: Number(process.env.PORT ?? 4000),

  db: {
    host: required('DB_HOST'),
    port: Number(process.env.DB_PORT ?? 5432),
    user: required('DB_USER'),
    password: process.env.DB_PASSWORD ?? '', // empty string is valid (e.g. local root with no password)
    database: required('DB_NAME'),
    connectionLimit: Number(process.env.DB_CONNECTION_LIMIT ?? 10),
    // "Today" in reports and the dashboard is the shop's day, not the server's. Indian shops: Asia/Kolkata.
    timeZone: process.env.DB_TIMEZONE ?? 'Asia/Kolkata',
  },

  jwt: {
    accessSecret: required('JWT_ACCESS_SECRET'),
    refreshSecret: required('JWT_REFRESH_SECRET'),
    accessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN ?? '15m',
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN ?? '7d',
  },

  corsOrigin: process.env.CORS_ORIGIN ?? '*',

  rateLimit: {
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS ?? 900000),
    max: Number(process.env.RATE_LIMIT_MAX ?? 200),
    authMax: Number(process.env.AUTH_RATE_LIMIT_MAX ?? 20),
  },

  payments: {
    // Public key id the frontend passes to the gateway's checkout SDK. Safe to expose client-side.
    gatewayKeyId: process.env.PAYMENTS_GATEWAY_KEY_ID ?? '',
    // Secret used only to verify webhook signatures server-side. Never sent to the client.
    webhookSecret: process.env.PAYMENTS_WEBHOOK_SECRET ?? '',
  },
};
