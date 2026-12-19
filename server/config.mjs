import { randomBytes } from 'node:crypto';

const mode = process.env.APP_MODE || 'demo';
export const config = {
  mode,
  live: mode === 'live',
  port: Number(process.env.PORT || 8787),
  secret: process.env.SESSION_SECRET || randomBytes(32).toString('hex'),
  databaseUrl: process.env.DATABASE_URL,
  openaiKey: process.env.OPENAI_API_KEY,
  model: process.env.OPENAI_MODEL || 'gpt-5.4-mini',
  embeddingModel: process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small',
  voiceProvider: process.env.VOICE_PROVIDER || 'browser',
  deepgramKey: process.env.DEEPGRAM_API_KEY,
  speechModel: process.env.DEEPGRAM_STT_MODEL || 'nova-3',
  voiceModel: process.env.DEEPGRAM_TTS_MODEL || 'aura-2-thalia-en',
  minimumScore: Number(process.env.RAG_MIN_SCORE || 0.40),
  faults: mode === 'demo' || process.env.DEMO_FAULTS === 'true',
};

export function validateConfig() {
  if (!['live', 'demo'].includes(mode)) throw new Error('APP_MODE must be live or demo.');
  if (!['browser', 'deepgram'].includes(config.voiceProvider)) throw new Error('VOICE_PROVIDER must be browser or deepgram.');
  if (config.voiceProvider === 'deepgram' && !config.deepgramKey) throw new Error('Deepgram voice requires DEEPGRAM_API_KEY.');
  if (!(config.minimumScore >= 0 && config.minimumScore <= 1)) {
    throw new Error('RAG_MIN_SCORE must be between zero and one.');
  }
  if (!config.live) return;
  const missing = ['DATABASE_URL', 'OPENAI_API_KEY'].filter((key) => !process.env[key]);
  if ((process.env.SESSION_SECRET?.length || 0) < 32) missing.push('SESSION_SECRET (32 characters or more)');
  if (missing.length) throw new Error(`Live mode requires ${missing.join(', ')}.`);
}
