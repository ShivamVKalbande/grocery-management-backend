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
    // A hosted database (Neon, Render…) gives one DATABASE_URL; your own PostgreSQL uses the DB_* settings.
    url: process.env.DATABASE_URL?.trim() || undefined,
    host: process.env.DATABASE_URL ? (process.env.DB_HOST ?? '') : required('DB_HOST'),
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DATABASE_URL ? (process.env.DB_USER ?? '') : required('DB_USER'),
    password: process.env.DB_PASSWORD ?? '', // empty string is valid (e.g. local root with no password)
    database: process.env.DATABASE_URL ? (process.env.DB_NAME ?? '') : required('DB_NAME'),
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

  // One address, or several separated by commas (e.g. your Vercel address and a custom domain).
  corsOrigin: (() => {
    const v = process.env.CORS_ORIGIN ?? '*';
    if (v === '*') return '*';
    const list = v.split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
    return list.length === 1 ? list[0] : list;
  })() as string | string[],

  // Behind a hosting proxy (Render, Railway, Heroku…) set TRUST_PROXY=1 so the rate limits see each visitor's own
  // address instead of the proxy's (otherwise everyone shares one limit and sign-ins get blocked).
  trustProxy: process.env.TRUST_PROXY ? (/^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY === 'true') : false,

  rateLimit: {
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS ?? 900000),
    max: Number(process.env.RATE_LIMIT_MAX ?? 200),
    authMax: Number(process.env.AUTH_RATE_LIMIT_MAX ?? 20),
  },

  payments: {
    // The platform-wide gateway (one Razorpay account) is off unless switched on. Shops take online
    // payment through their own UPI ID instead; per-shop Razorpay accounts come later.
    gatewayEnabled: process.env.PAYMENTS_GATEWAY_ENABLED === 'true',
    // Public key id the frontend passes to the gateway's checkout SDK. Safe to expose client-side.
    gatewayKeyId: process.env.PAYMENTS_GATEWAY_KEY_ID ?? '',
    // Secret used only to verify webhook signatures server-side. Never sent to the client.
    webhookSecret: process.env.PAYMENTS_WEBHOOK_SECRET ?? '',
  },
};
