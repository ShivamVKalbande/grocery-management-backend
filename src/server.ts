import { createApp } from './app';
import { checkDbConnection, checkSeedData } from './config/database';
import { env } from './config/env';
import { checkMigrations } from './config/migrations';
import { remindDueBills } from './modules/expenses/service';

async function main() {
  await checkDbConnection();
  await checkMigrations();
  await checkSeedData();
  const app = createApp();
  app.listen(env.port, () => {
    // eslint-disable-next-line no-console
    console.log(`grocery-saas-backend listening on :${env.port} (${env.nodeEnv})`);
  });
  // Monthly bill reminders: checked at start and every hour (each bill is reminded once a month).
  const remind = () => remindDueBills().catch((err) => console.error('Bill reminders failed:', err)); // eslint-disable-line no-console
  void remind();
  setInterval(remind, 60 * 60 * 1000).unref();
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Failed to start server:', err instanceof Error && /missing .*migration/.test(err.message) ? err.message : err);
  process.exit(1);
});
