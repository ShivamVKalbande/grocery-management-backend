// Runs before any test file and before any app module reads its configuration.
//
// SAFETY: the test suite deletes EVERY row from the database it connects to. So it must only ever use
// the dedicated test configuration — never fall back to your normal .env (which points at your real data).
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';

process.env.NODE_ENV = 'test';

const envTestFile = path.resolve(__dirname, '../.env.test');
if (!fs.existsSync(envTestFile)) {
  throw new Error(
    [
      '',
      'Refusing to run the tests: .env.test was not found.',
      '',
      'These tests DELETE ALL DATA in the database they use, so they will not guess which one to use or',
      'fall back to your normal .env. Set up a separate throwaway test database first:',
      '  1. Create an empty database whose name contains "test", e.g. grocery_saas_test',
      '  2. Run every file in migrations/ against it, then seeds/001_roles.sql',
      '  3. Copy .env.test.example to .env.test and set DB_USER / DB_PASSWORD / DB_NAME for that database',
      '',
    ].join('\n')
  );
}

dotenv.config({ path: envTestFile });
