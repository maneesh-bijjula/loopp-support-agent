import { readFile } from 'node:fs/promises';
import pg from 'pg';

export const policies = (await readFile(new URL('../policies/billing.md', import.meta.url), 'utf8'))
  .split(/^## /m).slice(1).map((section) => {
    const match = section.match(/^([^\n]+)\n<!-- (.+) -->\n([\s\S]+)$/);
    if (!match) throw new Error('Every policy section needs a heading, metadata and body.');
    return { ...JSON.parse(match[2]), title: match[1], body: match[3].trim() };
  });

export function memoryStore() {
  const sessions = new Map();
  const tickets = new Map();
  return {
    async load(id) { return structuredClone(sessions.get(id)?.state); },
    async save(id, state) { sessions.set(id, { state: structuredClone(state), updated: Date.now() }); },
    async ticket(id, key, receipt) {
      if (!tickets.has(`${id}/${key}`)) tickets.set(`${id}/${key}`, receipt);
      return tickets.get(`${id}/${key}`);
    },
    async prune() {
      for (const [id, session] of sessions) {
        if (session.updated > Date.now() - 86_400_000) continue;
        sessions.delete(id);
        for (const key of tickets.keys()) if (key.startsWith(`${id}/`)) tickets.delete(key);
      }
    },
    async ready() { return true; },
  };
}

export function pgStore(connectionString) {
  const pool = new pg.Pool({ connectionString, max: 8, connectionTimeoutMillis: 2500, statement_timeout: 3500,
    onConnect: (client) => client.query('SET search_path TO public, extensions'),
  });
  pool.on('error', (error) => console.error('Idle database connection failed', error.code || error.name));
  return {
    async load(id) {
      return (await pool.query('SELECT state FROM support_sessions WHERE id = $1', [id])).rows[0]?.state;
    },
    async save(id, state) {
      await pool.query(`INSERT INTO support_sessions (id, state) VALUES ($1, $2)
        ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`, [id, state]);
    },
    async ticket(id, key, receipt) {
      const { rows } = await pool.query(`INSERT INTO support_tickets (session_id, action_key, receipt) VALUES ($1, $2, $3)
        ON CONFLICT (session_id, action_key) DO UPDATE SET action_key = EXCLUDED.action_key RETURNING receipt`, [id, key, receipt]);
      return rows[0].receipt;
    },
    async policy(id, account) {
      const { rows } = await pool.query(`SELECT id, title, version, tier, contract, body FROM support_policy_sections
        WHERE id = $1 AND tier IN ('all', $2) AND contract IN ('all', $3)`, [id, account.tier, account.contract]);
      return rows[0];
    },
    async search(vector, account, threshold) {
      const { rows } = await pool.query(`SELECT id, title, version, tier, contract, topics, body,
        1 - (embedding <=> $1::vector) AS score FROM support_policy_sections
        WHERE tier IN ('all', $2) AND contract IN ('all', $3)
          AND (embedding <=> $1::vector) <= 1 - $4::double precision
        ORDER BY embedding <=> $1::vector LIMIT 4`, [JSON.stringify(vector), account.tier, account.contract, threshold]);
      return rows;
    },
    async install(sections) {
      const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
      const conn = await pool.connect();
      try {
        await conn.query('BEGIN');
        await conn.query('SELECT pg_advisory_xact_lock(470113)');
        await conn.query(schema);
        await conn.query('DELETE FROM support_policy_sections');
        for (const { id, title, version, tier, contract, topics, body, vector } of sections) {
          await conn.query(`INSERT INTO support_policy_sections (id, title, version, tier, contract, topics, body, embedding)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector)`, [id, title, version, tier, contract, topics, body, JSON.stringify(vector)]);
        }
        await conn.query('COMMIT');
      } catch (error) {
        await conn.query('ROLLBACK');
        throw error;
      } finally {
        conn.release();
      }
    },
    async prune() {
      await pool.query("DELETE FROM support_sessions WHERE updated_at < now() - interval '1 day'");
      await pool.query("DELETE FROM support_tickets WHERE created_at < now() - interval '1 day'");
    },
    async ready() {
      try {
        const { rows } = await pool.query('SELECT EXISTS (SELECT 1 FROM support_policy_sections) AS seeded');
        return rows[0].seeded;
      } catch (error) {
        if (error.code === '42P01') return false;
        throw error;
      }
    },
    close: () => pool.end(),
  };
}
