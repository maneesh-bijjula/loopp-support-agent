import assert from 'node:assert/strict';
import test from 'node:test';
import { runTurn, validatedQuote, redact } from '../server/agent.mjs';
import { newSession } from '../server/fixtures.mjs';
import { memoryStore, policies } from '../server/storage.mjs';
import { responseEvents } from '../server/providers.mjs';

function setup(options = {}) {
  const session = newSession();
  const store = memoryStore();
  let turn = 0;
  return {
    session, store,
    async send(text, fields = {}) {
      const events = [];
      const result = await runTurn({ id: String(++turn), sessionId: 'fixture-session', session, store, text,
        channel: 'chat', settings: { live: false }, started: performance.now(), signal: new AbortController().signal,
        emit: (event) => events.push(event), ...options, ...fields });
      return { ...result, events };
    },
  };
}

test('streams progress and only cites eligible annual policy for a refund', async () => {
  const { send } = setup();
  const result = await send('Can I get a refund for my latest invoice?');
  assert.equal(result.trace.status, 'complete');
  assert.deepEqual(result.trace.steps.map(({ name }) => name), ['Verify identity', 'Look up subscription', 'Check contract', 'Find applicable policy', 'Verify answer against sources']);
  assert.ok(result.events.filter(({ type }) => type === 'assistant.delta').length > 1);
  assert.ok(result.citations.every(({ id }) => id === 'annual-review'));
  assert.match(result.output, /does not guarantee a refund/);
  assert.equal(result.trace.inputTokens, null);
});

test('uses the Starter monthly and standard queue sources without leaking the Pro plan', async () => {
  const { send, session } = setup();
  session.accountId = 'starter-monthly';
  const policy = await send('What is the cancellation policy for my monthly subscription?');
  assert.match(policy.output, /next renewal/);
  const followup = await send('How long does a billing review take?', { channel: 'voice' });
  assert.match(followup.output, /three business days/);
  assert.ok(followup.trace.retrieval.every(({ id }) => id !== 'pro-support' && id !== 'annual-review'));
});

test('starts a review in chat, confirms by voice, and returns the same receipt on repeat', async () => {
  const { send, session } = setup();
  const request = await send('Can you open a billing review for my latest invoice?');
  assert.match(request.output, /Would you like me to submit it/);
  assert.ok(request.citations.some(({ id }) => id === 'pro-support'));
  assert.ok(request.trace.steps.some(({ name }) => name === 'Load tier support guide'));
  assert.equal(session.pending.invoice, 'INV-2041');
  assert.equal(session.tickets.length, 0);
  const confirmation = await send('Yes, please!', { channel: 'voice' });
  const first = session.tickets[0];
  assert.match(confirmation.output, new RegExp(first.id));
  assert.equal(first.queue, 'Priority');
  await send('Open a billing review.');
  await send('Confirm.');
  assert.deepEqual(session.tickets, [first]);
});

test('declines a pending review and blocks unverified accounts and foreign invoices', async () => {
  const { send, session } = setup();
  await send('Open a billing review.');
  assert.match((await send('No thanks')).output, /cancelled/);
  assert.equal(session.pending, null);
  assert.equal(session.tickets.length, 0);
  const invoice = await send('Open a billing review for INV-1058.');
  assert.equal(invoice.trace.status, 'escalated');
  session.accountId = 'unverified';
  const identity = await send('What is my invoice?', { channel: 'voice' });
  assert.deepEqual(identity.trace.steps.map(({ name }) => name), ['Verify identity']);
  assert.match(identity.output, /human handoff/);
});

for (const [fault, pattern] of [['timeout', /timed out/], ['rate_limit', /busy/], ['tool', /contract check/]]) {
  test(`recovers from ${fault} in the same session`, async () => {
    const { send } = setup();
    const failed = await send('Can I refund my invoice?', { fault });
    assert.equal(failed.trace.status, 'failed');
    assert.match(failed.output, pattern);
    assert.equal((await send('Can I refund my invoice?')).trace.status, 'complete');
  });
}

test('escalates out-of-scope questions and rejects invented, partial, and unknown-source quotes', async () => {
  const { send } = setup();
  const answer = await send('Can you refund my airline ticket?');
  assert.equal(answer.trace.status, 'escalated');
  assert.equal(answer.citations.length, 0);
  assert.equal(validatedQuote('annual-review|A review does not guarantee a refund.', policies), null);
  assert.equal(validatedQuote('annual-review|Refunds are guaranteed.', policies), null);
  assert.equal(validatedQuote('missing|Include the invoice reference when requesting review.', policies), null);
});

test('uses live provider usage and validates the source line before sending it', async () => {
  const source = policies.find(({ id }) => id === 'annual-review');
  const settings = { live: true, model: 'gpt-5.4-mini', minimumScore: 0.4 };
  const providers = {
    async embed() { return { vectors: [[1]], tokens: 11 }; },
    async *chooseEvidence() {
      yield { line: 'annual-review|Your refund is guaranteed.' };
      yield { line: 'annual-review|Include the invoice reference when requesting review.' };
      yield { usage: { input_tokens: 400, output_tokens: 20 } };
    },
  };
  const { send, store } = setup({ settings, providers });
  store.search = async () => [{ ...source, score: 0.81 }];
  const result = await send('Do you need my invoice for a billing review?');
  assert.equal(result.output, 'Include the invoice reference when requesting review.');
  assert.deepEqual(result.citations.map(({ id }) => id), ['annual-review']);
  assert.ok(result.trace.prompt);
  assert.equal(result.trace.inputTokens, 400);
  assert.ok(result.trace.cost > 0);
});

test('an interrupted turn emits no additional text', async () => {
  const { send } = setup();
  const abort = new AbortController();
  const events = [];
  const result = await send('Can I get a refund for my invoice?', { signal: abort.signal, emit(event) {
    events.push(event);
    if (event.type === 'assistant.delta') abort.abort();
  } });
  assert.equal(result.trace.status, 'interrupted');
  assert.equal(events.filter(({ type }) => type === 'assistant.delta').length, 1);
});

test('redacts common credentials before saving support transcripts', () => {
  assert.equal(redact('m@example.com 415-555-0193 INV-2041 sk-abcdefghijklmnopqrst'), '[email removed] [number removed] INV-2041 [secret removed]');
});

test('parses provider events split across arbitrary CRLF and UTF-8 chunks', async () => {
  const data = Buffer.from('event: response.output_text.delta\r\ndata: {"delta":"Café"}\r\n\r\ndata: {"type":"response.completed"}');
  const body = (async function* () { for (const byte of data) yield Buffer.from([byte]); })();
  const events = [];
  for await (const event of responseEvents(body)) events.push(event);
  assert.deepEqual(events, [{ delta: 'Café' }, { type: 'response.completed' }]);
});
