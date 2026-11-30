import WebSocket from 'ws';
import { config } from './config.mjs';
import { ProviderError } from './providers.mjs';

export function openTranscription({ sampleRate, onEvent, onError }) {
  const query = new URLSearchParams({ model: config.speechModel, encoding: 'linear16', sample_rate: sampleRate,
    channels: 1, language: 'en-US', interim_results: true, endpointing: 400, utterance_end_ms: 1100, vad_events: true, smart_format: true });
  const socket = new WebSocket(`wss://api.deepgram.com/v1/listen?${query}`, {
    headers: { Authorization: `Token ${config.deepgramKey}` }, handshakeTimeout: 4500,
  });
  let segments = [];
  let finished = false;
  let ready = false;
  function finishUtterance() {
    const text = segments.join(' ').trim();
    segments = [];
    if (text) onEvent({ type: 'voice.final', text });
  }
  function fail() {
    if (finished) return;
    onError('Live transcription disconnected. You can reconnect voice or keep chatting.');
    close();
  }
  function close() {
    finished = true;
    clearTimeout(limit);
    if (socket.readyState === WebSocket.OPEN) socket.close(1000);
    if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
  }
  const limit = setTimeout(() => {
    if (!finished) onError('This voice session reached its time limit. Turn voice back on to continue.');
    close();
  }, 180_000).unref();
  socket.on('open', () => { ready = true; onEvent({ type: 'voice.ready' }); });
  socket.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'SpeechStarted') onEvent({ type: 'voice.speech_start' });
      if (msg.type === 'UtteranceEnd') finishUtterance();
      if (msg.type !== 'Results') return;
      const delta = msg.channel?.alternatives?.[0]?.transcript || '';
      if (msg.is_final && delta) segments.push(delta);
      const text = [...segments, ...(msg.is_final ? [] : [delta])].join(' ').trim();
      if (text) onEvent({ type: 'voice.partial', text });
      if (msg.speech_final) finishUtterance();
    } catch {
      fail();
    }
  });
  socket.on('error', fail);
  socket.on('close', fail);
  return {
    audio(data) {
      if (ready && socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 262_144) socket.send(data, { binary: true });
    },
    close,
  };
}

export async function streamSpeech(text, signal, emit) {
  const params = new URLSearchParams({ model: config.voiceModel, encoding: 'linear16', sample_rate: '24000', container: 'none' });
  const response = await fetch(`https://api.deepgram.com/v1/speak?${params}`, {
    method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    headers: { Authorization: `Token ${config.deepgramKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: text.slice(0, 1600) }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ProviderError(response.status === 429 ? 'rate_limit' : 'speech_unavailable');
  }
  let pending = Buffer.alloc(0);
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    pending = Buffer.concat([pending, chunk]);
    const length = pending.length - pending.length % 2400;
    if (length) {
      emit(pending.subarray(0, length).toString('base64'));
      pending = pending.subarray(length);
    }
  }
  const evenBytes = pending.length - pending.length % 2;
  if (evenBytes) emit(pending.subarray(0, evenBytes).toString('base64'));
}
