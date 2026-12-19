import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import WebSocket from 'ws';
import { createApp } from '../server/index.mjs';

const settings = { mode: 'demo', live: false, faults: true, secret: 'test-only', voiceProvider: 'deepgram', deepgramKey: 'provider-replaced-in-test' };

async function connect(base, cookie) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws', { headers: { cookie, origin: base } });
  const events = [];
  ws.on('message', (data) => events.push(JSON.parse(data.toString())));
  await once(ws, 'open');
  return {
    ws, events,
    send(msg) { ws.send(JSON.stringify(msg)); },
    async wait(condition, from = 0) {
      return new Promise((resolve, reject) => {
        const check = () => {
          const found = events.slice(from).find(condition);
          if (!found) return;
          clean(); resolve(found);
        };
        function clean() { clearTimeout(timer); ws.off('message', check); }
        const timer = setTimeout(() => { clean(); reject(new Error('No matching WebSocket event received')); }, 4000);
        ws.on('message', check);
        check();
      });
    },
  };
}

test('WebSocket session carries confirmation across modes, cancels audio, and restores the receipt', async (t) => {
  let recognizer;
  let synthCancelled = false;
  let inboundBytes = 0;
  const { server, sockets } = createApp({ settings,
    transcribe(options) {
      recognizer = options;
      queueMicrotask(() => options.onEvent({ type: 'voice.ready' }));
      return { audio(data) { inboundBytes += data.length; }, close() {} };
    },
    async speak(text, signal, emit) {
      emit('AAABAA==');
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1750);
        signal.addEventListener('abort', () => { clearTimeout(timer); synthCancelled = true; resolve(); }, { once: true });
      });
      if (!signal.aborted) emit('AgADAA==');
    },
  });
  t.after(async () => {
    for (const ws of sockets.clients) ws.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const bootstrap = await fetch(base + '/api/bootstrap');
  assert.equal(bootstrap.status, 200);
  const cookie = bootstrap.headers.get('set-cookie').split(';')[0];
  assert.match(bootstrap.headers.get('set-cookie'), /HttpOnly/);

  const client = await connect(base, cookie);
  await client.wait((e) => e.type === 'session');
  client.send({ type: 'turn.submit', text: 'Open a billing review' });
  const requested = await client.wait((e) => e.type === 'turn.answer');
  assert.equal(requested.pending.invoice, 'INV-2041');
  await client.wait((e) => e.type === 'turn.end' && e.turnId === requested.turnId);

  client.send({ type: 'voice.start', sampleRate: 48000 });
  await client.wait((e) => e.type === 'voice.ready');
  client.ws.send(Buffer.alloc(8));
  client.ws.send(Buffer.alloc(8));
  client.ws.send(Buffer.alloc(7));
  recognizer.onEvent({ type: 'voice.partial', text: 'Yes' });
  recognizer.onEvent({ type: 'voice.final', text: 'Yes, please' });
  const receipt = await client.wait((e) => e.type === 'turn.answer' && e.trace.channel === 'voice');
  assert.ok(client.events.some((e) => e.type === 'voice.partial' && e.text === 'Yes'));
  assert.equal(inboundBytes, 16);
  assert.match(receipt.tickets[0].id, /^BR-/);
  assert.equal(receipt.tickets[0].queue, 'Priority');
  await client.wait((e) => e.type === 'voice.audio' && e.turnId === receipt.turnId);
  recognizer.onEvent({ type: 'voice.speech_start' });
  client.send({ type: 'voice.interrupted', turnId: receipt.turnId });
  const end = await client.wait((e) => e.type === 'turn.end' && e.turnId === receipt.turnId);
  assert.equal(end.trace.status, 'interrupted');
  assert.equal(synthCancelled, true);
  assert.equal(client.events.filter((e) => e.type === 'voice.audio' && e.turnId === receipt.turnId).length, 1);
  await client.wait((e) => e.type === 'trace.update' && e.trace.voiceInterrupted);

  const disconnected = once(client.ws, 'close');
  client.ws.close();
  await disconnected;
  const reconnected = await connect(base, cookie);
  const { state } = await reconnected.wait((e) => e.type === 'session');
  assert.equal(state.tickets[0].id, receipt.tickets[0].id);
  assert.ok(state.messages.some((message) => message.text === 'Yes, please' && message.channel === 'voice'));
  assert.ok(state.traces.some((trace) => trace.id === receipt.turnId && trace.voiceInterrupted));
});

test('rejects unsigned sessions and cross-origin WebSockets', async (t) => {
  const { server } = createApp({ settings });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const context = await fetch(base + '/api/bootstrap');
  const cookie = context.headers.get('set-cookie').split(';')[0];
  for (const headers of [{ origin: base }, { origin: 'https://example.com', cookie }]) {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws', { headers });
    const [error] = await once(ws, 'error');
    assert.match(error.message, /403/);
  }
});

test('browser voice transcripts share a chat session without a speech API', async (t) => {
  const { server, sockets } = createApp({ settings: { ...settings, voiceProvider: 'browser' },
    transcribe() { assert.fail('Browser voice must not open a speech-provider stream'); },
    async speak() { assert.fail('Browser voice must not call server speech synthesis'); },
  });
  t.after(async () => {
    for (const ws of sockets.clients) ws.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const bootstrap = await fetch(base + '/api/bootstrap');
  const cookie = bootstrap.headers.get('set-cookie').split(';')[0];
  const client = await connect(base, cookie);
  const { state } = await client.wait((event) => event.type === 'session');
  assert.equal(state.voice, 'browser');
  client.send({ type: 'turn.submit', text: 'Open a billing review' });
  const proposal = await client.wait((event) => event.type === 'turn.answer');
  assert.equal(proposal.pending.invoice, 'INV-2041');
  await client.wait((event) => event.type === 'turn.end' && event.turnId === proposal.turnId);
  client.send({ type: 'turn.submit', channel: 'voice', text: 'Yes, please' });
  const confirmation = await client.wait((event) => event.type === 'turn.answer' && event.trace.channel === 'voice');
  assert.equal(confirmation.message.channel, 'voice');
  assert.equal(confirmation.tickets[0].invoice, 'INV-2041');
  await client.wait((event) => event.type === 'turn.end' && event.turnId === confirmation.turnId);
  assert.equal(client.events.some((event) => event.type === 'voice.audio'), false);
});
