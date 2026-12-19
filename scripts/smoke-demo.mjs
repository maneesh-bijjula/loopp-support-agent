import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';

const [address, ...flags] = process.argv.slice(2);
if (!address || flags.length > 2 || flags.some((flag) => flag !== '--live' && !flag.startsWith('--audio='))) {
  throw new Error('Usage: npm run smoke -- <base-url> [--live] [--audio=path/to/mono-16-bit.wav]');
}
const base = new URL(address);
assert.ok(['http:', 'https:'].includes(base.protocol) && !base.username && !base.password, 'Use an HTTP(S) base URL without credentials');
const requireLive = flags.includes('--live');
const audioFlag = flags.find((flag) => flag.startsWith('--audio='));
const audio = audioFlag ? await readWave(audioFlag.slice('--audio='.length)) : null;

async function readWave(file) {
  const wave = await readFile(file);
  assert.ok(wave.length >= 44 && wave.toString('ascii', 0, 4) === 'RIFF' && wave.toString('ascii', 8, 12) === 'WAVE', 'Expected a PCM WAV file');
  let format;
  let pcm;
  for (let index = 12; index + 8 <= wave.length;) {
    const id = wave.toString('ascii', index, index + 4);
    const size = wave.readUInt32LE(index + 4);
    const start = index + 8;
    assert.ok(start + size <= wave.length, 'WAV chunk is truncated');
    if (id === 'fmt ') format = wave.subarray(start, start + size);
    if (id === 'data') pcm = wave.subarray(start, start + size);
    index = start + size + size % 2;
  }
  assert.ok(format?.length >= 16 && format.readUInt16LE(0) === 1 && format.readUInt16LE(2) === 1 && format.readUInt16LE(14) === 16,
    'Speech sample must be mono, signed 16-bit PCM');
  const sampleRate = format.readUInt32LE(4);
  assert.ok([16000, 24000, 48000].includes(sampleRate), 'Use 16, 24, or 48 kHz audio');
  assert.ok(pcm?.length && pcm.length % 2 === 0 && pcm.length <= sampleRate * 12, 'Use an even-length utterance under six seconds');
  return { sampleRate, pcm };
}

async function request(path, timeout = 15_000) {
  const response = await fetch(new URL(path, base), { signal: AbortSignal.timeout(timeout) });
  assert.ok(response.ok, `${path} returned HTTP ${response.status}`);
  return response;
}

const status = await (await request('/healthz', 75_000)).json();
assert.ok(['live', 'demo'].includes(status.mode), 'Unexpected application mode');
if (requireLive) assert.equal(status.mode, 'live', 'The public demo is running without live providers');
const bootstrap = await request('/api/bootstrap');
const cookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0];
assert.ok(cookie?.startsWith('harbordesk='), 'Server did not issue a HarborDesk session');
const location = new URL('/ws', base);
location.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
const socket = new WebSocket(location, { headers: { cookie, origin: base.origin }, handshakeTimeout: 8000 });
const events = [];
socket.on('message', (raw) => events.push(JSON.parse(raw.toString())));

async function waitFor(predicate, start = 0, timeout = 18_000, label = 'event') {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const failed = events.slice(start).find(({ type }) => ['error', 'turn.error', 'voice.error'].includes(type));
    if (failed) throw new Error(failed.message);
    const item = events.slice(start).find(predicate);
    if (item) return item;
    if (socket.readyState !== WebSocket.OPEN) throw new Error(`Socket closed before receiving ${label}`);
    await delay(35);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
const send = (event) => socket.send(JSON.stringify(event));

async function turn(text, channel = 'chat') {
  const start = events.length;
  send({ type: 'turn.submit', text, channel });
  const answer = await waitFor(({ type }) => type === 'turn.answer', start, 18_000, 'chat answer');
  await waitFor(({ type, turnId }) => type === 'turn.end' && turnId === answer.turnId, start, 18_000, 'completed chat turn');
  return { answer, events: events.slice(start) };
}

try {
  await once(socket, 'open');
  const { state } = await waitFor(({ type }) => type === 'session');
  assert.equal(state.mode, status.mode);
  const question = await turn('Can I get a refund for my latest invoice?');
  assert.equal(question.answer.trace.status, 'complete');
  assert.ok(question.events.some(({ type }) => type === 'step'), 'No streamed tool progress received');
  assert.ok(question.events.some(({ type }) => type === 'assistant.delta'), 'No streamed reply received');
  assert.ok(question.answer.message?.citations?.some(({ id }) => id === 'annual-review'), 'Missing annual plan source');
  if (status.mode === 'live') {
    const { prompt, inputTokens, outputTokens, embeddingTokens, cost } = question.answer.trace;
    assert.ok(prompt && inputTokens > 0 && outputTokens > 0 && embeddingTokens > 0, 'Missing live prompt or provider usage');
    assert.ok(cost === null || cost > 0, 'Unexpected cost estimate');
  }
  console.log('PASS  Streaming, annual plan evidence, and trace');

  const proposal = await turn('Open a billing review for my latest invoice.');
  assert.equal(proposal.answer.pending?.invoice, 'INV-2041');
  assert.equal(proposal.answer.tickets.length, 0, 'Review was created before confirmation');
  assert.ok(proposal.answer.message?.citations?.some(({ id }) => id === 'pro-support'), 'Missing tier support guide');
  let receipt;
  if (audio) {
    assert.equal(state.voice, 'streaming', 'Audio verification needs a streaming speech provider');
    const start = events.length;
    send({ type: 'voice.start', sampleRate: audio.sampleRate });
    await waitFor(({ type }) => type === 'voice.ready', start, 7000, 'voice connection');
    const chunk = audio.sampleRate * 2 * 0.04;
    const data = Buffer.concat([audio.pcm, Buffer.alloc(audio.sampleRate * 2)]);
    for (let offset = 0; offset < data.length; offset += chunk) {
      socket.send(data.subarray(offset, offset + chunk));
      await delay(40);
    }
    const transcript = await waitFor(({ type }) => type === 'voice.final', start, 12_000, 'final voice transcript');
    assert.match(transcript.text, /yes[,\s]+please/i, 'Speech sample should say “Yes, please”');
    const spoken = await waitFor(({ type, trace }) => type === 'turn.answer' && trace.channel === 'voice', start, 18_000, 'voice confirmation');
    const frame = await waitFor(({ type, turnId }) => type === 'voice.audio' && turnId === spoken.turnId, start, 15_000, 'synthesized audio');
    assert.ok(Buffer.from(frame.pcm, 'base64').length > 0);
    const end = await waitFor(({ type, turnId }) => type === 'turn.end' && turnId === spoken.turnId, start, 18_000, 'completed voice turn');
    assert.ok(end.trace.firstAudioMs > 0);
    assert.ok(events.slice(start).some(({ type }) => type === 'voice.partial'), 'No interim voice transcript received');
    send({ type: 'voice.stop' });
    receipt = spoken.tickets[0];
    console.log('PASS  Streaming speech transcription and synthesis, with confirmation across modes');
  } else if (state.voice === 'browser') {
    const spoken = await turn('Yes, please.', 'voice');
    assert.equal(spoken.answer.trace.channel, 'voice');
    assert.equal(spoken.answer.message?.channel, 'voice');
    receipt = spoken.answer.tickets[0];
    console.log('PASS  Browser voice transcript uses the shared support session');
  } else {
    receipt = (await turn('Yes, please.')).answer.tickets[0];
    console.log('SKIP  Live speech sample. Use --audio=path/to/yes-please.wav to verify speech providers.');
  }
  assert.match(receipt?.id || '', /^BR-/);
  assert.equal(receipt.queue, 'Priority');
  await turn('Open a billing review.');
  const duplicate = await turn('Yes, please.');
  assert.deepEqual(duplicate.answer.tickets, [receipt]);
  console.log('PASS  Confirmation, Priority routing, and duplicate receipt protection');

  const unsupported = await turn('Can you refund my airline ticket?');
  assert.equal(unsupported.answer.trace.status, 'escalated');
  assert.equal(unsupported.answer.message?.citations?.length || 0, 0);
  console.log('PASS  Unsupported requests escalate');
  console.log(`HarborDesk smoke check passed (${status.mode} mode).`);
} finally {
  socket.close();
}
