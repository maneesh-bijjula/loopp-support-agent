export type Channel = 'chat' | 'voice';
export type Status = 'running' | 'complete' | 'interrupted' | 'escalated' | 'failed';
export type Citation = { id: string; title: string; version: string; excerpt: string };
export type Message = { id: string; turnId: string; role: 'user' | 'assistant'; channel: Channel; text: string; citations?: Citation[]; status?: Status };
export type Step = { name: string; status: 'running' | 'done' | 'failed' | 'cancelled'; elapsedMs: number | null; detail: string };
export type Ticket = { id: string; invoice: string; queue: string; accountId: string };
export type Pending = { invoice: string } | null;
export type Trace = {
  id: string; channel: Channel; status: Status; steps: Step[];
  retrieval: { id: string; title: string; score: number }[];
  prompt: { template: string; input: unknown } | null; model: string | null;
  inputTokens: number | null; outputTokens: number | null; embeddingTokens: number | null; cost: number | null;
  firstTextMs: number | null; firstAudioMs: number | null; totalMs: number; escalation?: string; error?: string; voiceInterrupted?: boolean;
};
export type Session = {
  accountId: string; accounts: { id: string; label: string }[]; messages: Message[]; traces: Trace[];
  pending: Pending; tickets: Ticket[]; voice: 'streaming' | 'browser'; faults: boolean; mode: 'live' | 'demo';
};
export type Receive =
  | { type: 'session'; state: Session }
  | { type: 'turn.start'; turnId: string; message: Message }
  | { type: 'step'; turnId: string; step: Step }
  | { type: 'assistant.delta'; turnId: string; delta: string }
  | { type: 'citation'; turnId: string; citation: Citation }
  | { type: 'turn.answer'; turnId: string; message: Message | null; pending: Pending; tickets: Ticket[]; trace: Trace }
  | { type: 'turn.end'; turnId: string; trace: Trace }
  | { type: 'trace.update'; trace: Trace }
  | { type: 'turn.error'; turnId: string; message: string }
  | { type: 'voice.audio'; turnId: string; pcm: string }
  | { type: 'voice.partial' | 'voice.final'; text: string }
  | { type: 'voice.ready' | 'voice.speech_start' }
  | { type: 'voice.error' | 'voice.warning' | 'error'; message: string };

export function upsert<T>(items: T[], item: T, key: (value: T) => string) {
  const at = items.findIndex((current) => key(current) === key(item));
  return at === -1 ? [...items, item] : items.map((current, index) => index === at ? item : current);
}
