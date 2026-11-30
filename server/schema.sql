CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS support_policy_sections (
  id text PRIMARY KEY,
  title text NOT NULL,
  version text NOT NULL,
  tier text NOT NULL,
  contract text NOT NULL,
  topics text[] NOT NULL,
  body text NOT NULL,
  embedding vector(1536) NOT NULL
);

CREATE TABLE IF NOT EXISTS support_sessions (
  id uuid PRIMARY KEY,
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS support_sessions_updated_at ON support_sessions (updated_at);

CREATE TABLE IF NOT EXISTS support_tickets (
  session_id uuid NOT NULL,
  action_key text NOT NULL,
  receipt jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, action_key)
);

CREATE INDEX IF NOT EXISTS support_tickets_created_at ON support_tickets (created_at);

ALTER TABLE support_policy_sections ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_tickets ENABLE ROW LEVEL SECURITY;
