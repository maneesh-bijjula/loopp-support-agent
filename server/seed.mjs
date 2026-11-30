import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.mjs';
import { embed } from './providers.mjs';
import { pgStore, policies } from './storage.mjs';

export async function seedPolicies(store) {
  const { vectors } = await embed(policies.map(({ title, topics, body }) => `${title}\n${topics.join(', ')}\n${body}`));
  await store.install(policies.map((section, index) => ({ ...section, vector: vectors[index] })));
  console.log(`Seeded ${policies.length} policy sections.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!config.databaseUrl || !config.openaiKey) throw new Error('DATABASE_URL and OPENAI_API_KEY are required to seed policies.');
  const store = pgStore(config.databaseUrl);
  try { await seedPolicies(store); } finally { await store.close(); }
}
