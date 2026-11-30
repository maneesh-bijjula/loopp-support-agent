import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { pgStore, policies } from '../server/storage.mjs';
import { newSession } from '../server/fixtures.mjs';

const connection = process.env.TEST_DATABASE_URL;

test('pgvector applies plan and contract filters and persists a single review receipt', { skip: !connection }, async (t) => {
  const admin = new pg.Client({ connectionString: connection });
  await admin.connect();
  t.after(() => admin.end());
  // Match managed databases that install pgvector in a separate extensions schema.
  await admin.query('CREATE SCHEMA IF NOT EXISTS extensions; CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;');
  const store = pgStore(connection);
  t.after(() => store.close());
  assert.equal(await store.ready(), false);
  const vector = (first, second) => [first, second, ...Array(1534).fill(0)];
  const fixtureVectors = {
    'annual-review': vector(0.9, 0.3), 'monthly-review': vector(1, 0),
    'pro-support': vector(0.8, 0.6), 'starter-support': vector(1, 0),
  };
  await store.install(policies.map((policy) => ({ ...policy, vector: fixtureVectors[policy.id] || vector(0, 1) })));
  assert.equal(await store.ready(), true);
  const matches = await store.search(vector(1, 0), { tier: 'pro', contract: 'annual' }, 0.7);
  assert.deepEqual(matches.map(({ id }) => id), ['annual-review', 'pro-support']);
  assert.equal((await store.policy('pro-support', { tier: 'pro', contract: 'annual' })).id, 'pro-support');
  assert.equal(await store.policy('starter-support', { tier: 'pro', contract: 'annual' }), undefined);
  assert.equal((await store.search(vector(-1, 0), { tier: 'pro', contract: 'annual' }, 0.7)).length, 0);
  const id = randomUUID();
  const state = newSession();
  state.pending = { invoice: 'INV-2041' };
  await store.save(id, state);
  assert.deepEqual(await store.load(id), state);
  const first = await store.ticket(id, 'billing-review', { id: 'BR-FIRST' });
  const duplicate = await store.ticket(id, 'billing-review', { id: 'BR-DUPLICATE' });
  assert.deepEqual(duplicate, first);
});
