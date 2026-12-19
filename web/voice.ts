import { useEffect, useRef, useState } from 'react';

type BrowserRecognition = {
  continuous: boolean; interimResults: boolean; lang: string;
  processLocally?: boolean;
  onresult: ((event: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onstart: (() => void) | null;
  onend: (() => void) | null; onerror: ((event: { error: string }) => void) | null;
  start(): void; abort(): void;
};

type RecognitionConstructor = {
  new (): BrowserRecognition;
  available?: (options: { langs: string[]; processLocally: boolean }) => Promise<string>;
};
type SpeechWindow = Window & { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor };
export type VoiceStatus = 'off' | 'connecting' | 'listening' | 'processing' | 'speaking';
const silence = Array.from({ length: 19 }, () => 0.08);

export function useVoice({ send, audio, onPartial, onBargeIn, onError }: {
  send: (data: Record<string, unknown>) => boolean;
  audio: (data: ArrayBuffer) => void;
  onPartial: (text: string) => void;
  onBargeIn: () => void;
  onError: (message: string) => void;
}) {
  const [status, setStatus] = useState<VoiceStatus>('off');
  const [wave, setWave] = useState(silence);
  const context = useRef<AudioContext | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const worklet = useRef<AudioWorkletNode | null>(null);
  const recognition = useRef<BrowserRecognition | null>(null);
  const utterance = useRef<SpeechSynthesisUtterance | null>(null);
  const pendingSpeech = useRef(false);
  const ready = useRef(false);
  const generation = useRef(0);
  const enabled = useRef(false);
  const sources = useRef(new Set<AudioBufferSourceNode>());
  const playAt = useRef(0);
  const frame = useRef(0);
  const previous = useRef(0);
  const followup = useRef<number | undefined>(undefined);

  function cut() {
    const interrupted = sources.current.size > 0 || Boolean(utterance.current);
    playAt.current = 0;
    for (const source of sources.current) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    sources.current.clear();
    pendingSpeech.current = false;
    if (utterance.current) {
      utterance.current = null;
      window.speechSynthesis.cancel();
    }
    if (enabled.current && ready.current) setStatus('listening');
    return interrupted;
  }

  function stop(notify = true) {
    generation.current++;
    enabled.current = false;
    ready.current = false;
    cut();
    clearTimeout(followup.current);
    if (recognition.current) {
      recognition.current.onstart = null;
      recognition.current.onresult = null;
      recognition.current.onend = null;
      recognition.current.onerror = null;
      recognition.current.abort();
    }
    recognition.current = null;
    cancelAnimationFrame(frame.current);
    worklet.current?.disconnect();
    worklet.current = null;
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    void context.current?.close().catch(() => {});
    context.current = null;
    setWave(silence);
    setStatus('off');
    onPartial('');
    if (notify) send({ type: 'voice.stop' });
  }

  function listen() {
    if (!enabled.current || !recognition.current || pendingSpeech.current) return;
    try { recognition.current.start(); } catch { /* A recognition cycle may still be closing. */ }
  }

  async function start(mode: 'streaming' | 'browser') {
    if (enabled.current) return;
    const attempt = ++generation.current;
    enabled.current = true;
    setStatus('connecting');
    try {
      const browser = window as SpeechWindow;
      const Recognition = browser.SpeechRecognition || browser.webkitSpeechRecognition;
      if (mode === 'browser' && !Recognition) throw new Error('Speech recognition is unavailable in this browser. Try Chrome or continue typing.');
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone access requires HTTPS or localhost.');
      const ac = new AudioContext();
      context.current = ac;
      await ac.resume();
      const mic = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      if (attempt !== generation.current) { mic.getTracks().forEach((track) => track.stop()); return; }
      stream.current = mic;
      const input = ac.createMediaStreamSource(mic);
      const analyzer = ac.createAnalyser();
      analyzer.fftSize = 256;
      input.connect(analyzer);
      const frequencies = new Uint8Array(analyzer.frequencyBinCount);
      function update(timestamp: number) {
        if (timestamp - previous.current > 35) {
          analyzer.getByteFrequencyData(frequencies);
          setWave(silence.map((base, index) => Math.max(base, (frequencies[1 + index * 2] / 255) ** 1.5)));
          previous.current = timestamp;
        }
        frame.current = requestAnimationFrame(update);
      }
      frame.current = requestAnimationFrame(update);
      if (mode === 'streaming') {
        await ac.audioWorklet.addModule('/capture.js');
        if (attempt !== generation.current) return;
        const node = new AudioWorkletNode(ac, 'microphone-capture');
        worklet.current = node;
        node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => { if (ready.current) audio(event.data); };
        const silent = ac.createGain();
        silent.gain.value = 0;
        input.connect(node).connect(silent).connect(ac.destination);
        if (!send({ type: 'voice.start', sampleRate: ac.sampleRate })) throw new Error('Reconnect to the support session before enabling voice.');
        return;
      }
      if (!Recognition) return;
      const recognizer = new Recognition();
      recognizer.lang = 'en-US';
      recognizer.continuous = false;
      recognizer.interimResults = true;
      recognizer.onresult = (event) => {
        if (recognition.current !== recognizer || pendingSpeech.current) return;
        const final: string[] = [];
        let draft = '';
        for (let index = event.resultIndex; index < event.results.length; index++) {
          const result = event.results[index];
          const text = result[0].transcript.trim();
          if (result.isFinal && text) final.push(text);
          else if (!result.isFinal) draft += `${text} `;
        }
        if (final.length) {
          onPartial('');
          onBargeIn();
          pendingSpeech.current = send({ type: 'turn.submit', channel: 'voice', text: final.join(' ') });
          if (pendingSpeech.current) setStatus('processing');
        } else onPartial(draft.trim());
      };
      recognizer.onstart = markReady;
      recognizer.onend = () => {
        if (recognition.current !== recognizer || pendingSpeech.current) return;
        clearTimeout(followup.current);
        followup.current = window.setTimeout(listen, 150);
      };
      recognizer.onerror = ({ error }) => {
        if (error === 'no-speech' || error === 'aborted') return;
        stop();
        onError(error === 'not-allowed' || error === 'service-not-allowed'
          ? 'Allow microphone and speech recognition access in Chrome, or continue typing.'
          : 'Browser speech recognition is temporarily unavailable. You can retry voice or continue typing.');
      };
      // Prefer an installed local recognizer when the browser exposes it.
      if (Recognition.available && 'processLocally' in recognizer) {
        try {
          recognizer.processLocally = await Recognition.available({ langs: [recognizer.lang], processLocally: true }) === 'available';
        } catch { /* Older browsers may use their built-in online recognizer. */ }
      }
      if (attempt !== generation.current) return;
      recognition.current = recognizer;
      recognizer.start();
    } catch (error) {
      if (attempt !== generation.current) return;
      stop();
      const denied = error instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(error.name);
      onError(denied ? 'Microphone permission was denied. Allow access in your browser or keep chatting.'
        : error instanceof Error ? error.message : 'Could not start voice. You can keep chatting.');
    }
  }

  function markReady() {
    if (!enabled.current) return;
    ready.current = true;
    setStatus('listening');
  }

  function play(pcm: string) {
    const ac = context.current;
    if (!enabled.current || !ready.current || !ac) return;
    const bytes = Uint8Array.from(atob(pcm), (value) => value.charCodeAt(0));
    if (bytes.length < 2) return;
    const count = Math.floor(bytes.length / 2);
    const view = new DataView(bytes.buffer);
    const buffer = ac.createBuffer(1, count, 24000);
    const samples = buffer.getChannelData(0);
    for (let index = 0; index < samples.length; index++) samples[index] = view.getInt16(index * 2, true) / 32768;
    const source = ac.createBufferSource();
    source.buffer = buffer;
    source.connect(ac.destination);
    const at = Math.max(ac.currentTime + 0.035, playAt.current);
    playAt.current = at + buffer.duration;
    sources.current.add(source);
    source.onended = () => {
      sources.current.delete(source);
      source.disconnect();
      if (!sources.current.size && enabled.current && ready.current) setStatus('listening');
    };
    source.start(at);
    setStatus('speaking');
  }

  function browserSpeak(text: string) {
    if (!enabled.current || !recognition.current) return;
    if (!text || !window.speechSynthesis) { resumeBrowser(); return; }
    const speech = new SpeechSynthesisUtterance(text);
    speech.lang = 'en-US';
    utterance.current = speech;
    pendingSpeech.current = true;
    speech.onend = () => finishBrowserSpeech(speech);
    speech.onerror = () => finishBrowserSpeech(speech);
    setStatus('speaking');
    window.speechSynthesis.speak(speech);
  }

  function finishBrowserSpeech(speech: SpeechSynthesisUtterance) {
    if (utterance.current !== speech) return;
    utterance.current = null;
    resumeBrowser();
  }

  function resumeBrowser() {
    if (!enabled.current || !recognition.current) return;
    pendingSpeech.current = false;
    setStatus('listening');
    clearTimeout(followup.current);
    followup.current = window.setTimeout(listen, 180);
  }

  function awaitBrowserResponse() {
    if (!enabled.current || !recognition.current) return;
    pendingSpeech.current = true;
    clearTimeout(followup.current);
    setStatus('processing');
    recognition.current.abort();
  }

  useEffect(() => () => stop(false), []);
  return { status, wave, start, stop, cut, play, markReady, browserSpeak, resumeBrowser, awaitBrowserResponse };
}
