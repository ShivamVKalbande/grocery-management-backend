import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { env } from './config/env';
import { errorHandler, notFoundHandler } from './middleware/error.middleware';
import authRoutes from './modules/auth/routes';
import categoriesRoutes from './modules/categories/routes';
import customersRoutes from './modules/customers/routes';
import invoicesRoutes from './modules/invoices/routes';
import inventoryRoutes from './modules/inventory/routes';
import notificationsRoutes from './modules/notifications/routes';
import ordersRoutes from './modules/orders/routes';
import paymentsRoutes from './modules/payments/routes';
import paymentsWebhookRoute from './modules/payments/webhookRoute';
import masterRoutes from './modules/master/routes';
import productsRoutes from './modules/products/routes';
import reportsRoutes from './modules/reports/routes';
import expensesRoutes from './modules/expenses/routes';
import shopsRoutes from './modules/shops/routes';
import teamRoutes from './modules/team/routes';
import voiceRoutes from './modules/voice/routes';

export function createApp() {
  const app = express();
  if (env.trustProxy) app.set('trust proxy', env.trustProxy); // see TRUST_PROXY in .env.example

  app.use(helmet());
  app.use(cors({ origin: env.corsOrigin, credentials: true }));

  // Mounted BEFORE express.json(): this route needs the exact raw bytes the
  // gateway signed, which express.json() would have already consumed and
  // reserialized (not guaranteed byte-identical) had it run first.
  app.use('/api/v1/payments/webhook', paymentsWebhookRoute);

  app.use(express.json({ limit: '1mb' }));

  // Tighter limiter on auth specifically — this is the most credential-stuffing-prone surface.
  app.use(
    '/api/v1/auth',
    rateLimit({ windowMs: env.rateLimit.windowMs, max: env.rateLimit.authMax, standardHeaders: true, legacyHeaders: false })
  );
  app.use(rateLimit({ windowMs: env.rateLimit.windowMs, max: env.rateLimit.max }));

  app.get('/health', (_req, res) => res.json({ status: 'ok' }));

  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/shops', shopsRoutes);
  app.use('/api/v1/customers', customersRoutes);
  app.use('/api/v1/team', teamRoutes);
  app.use('/api/v1/categories', categoriesRoutes);
  app.use('/api/v1/products', productsRoutes);
  app.use('/api/v1/master-products', masterRoutes);
  app.use('/api/v1/inventory', inventoryRoutes);
  app.use('/api/v1/orders', ordersRoutes);
  app.use('/api/v1/payments', paymentsRoutes);
  app.use('/api/v1/invoices', invoicesRoutes);
  app.use('/api/v1/reports', reportsRoutes);
  app.use('/api/v1/expenses', expensesRoutes);
  app.use('/api/v1/voice', voiceRoutes);
  app.use('/api/v1/notifications', notificationsRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
