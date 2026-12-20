import { copyFile, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import { TEST_DATABASE_URL } from './env.js';
import { sleep } from './helpers.js';

// Its own schema, so the migrations can be replayed from 001 without touching the tests' tables.
const SCHEMA = 'migration_test';
const url = new URL(TEST_DATABASE_URL);
url.searchParams.set('options', `-c search_path=${SCHEMA}`);
const db = createPool(url.toString(), 5);
afterAll(async () => {
  await db.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await db.end();
});

describe('migration 002 on a live table', () => {
  it('does not deadlock with a transaction that read jobs and then updates it', async () => {
    await db.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
    const only001 = await mkdtemp(path.join(os.tmpdir(), 'taskrelay-mig-'));
    await copyFile(path.resolve('migrations/001_init.sql'), path.join(only001, '001_init.sql'));
    await migrate(db, only001);
    await db.query(`INSERT INTO jobs (type) VALUES ('bench')`);

    const app = await db.connect();
    try {
      await app.query('BEGIN');
      await app.query('SELECT count(*) FROM jobs'); // holds ACCESS SHARE until commit
      const migrating = migrate(db).then(
        () => 'ok',
        (e: Error) => e.message,
      );
      await sleep(300); // the migration is now waiting for our lock
      const updated = await app.query('UPDATE jobs SET priority = 1').then(
        () => 'ok',
        (e: Error) => e.message,
      );
      await app.query(updated === 'ok' ? 'COMMIT' : 'ROLLBACK');
      expect([updated, await migrating]).toEqual(['ok', 'ok']);
    } finally {
      app.release();
    }
  });
});
