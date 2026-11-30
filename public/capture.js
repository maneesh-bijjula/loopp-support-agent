class MicrophoneCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Int16Array(Math.round(sampleRate * 0.04));
    this.used = 0;
  }

  process(inputs) {
    const frames = inputs[0]?.[0];
    if (!frames) return true;
    for (const frame of frames) {
      this.samples[this.used++] = Math.round(Math.max(-1, Math.min(1, frame)) * (frame < 0 ? 32768 : 32767));
      if (this.used === this.samples.length) {
        this.port.postMessage(this.samples.buffer, [this.samples.buffer]);
        this.samples = new Int16Array(Math.round(sampleRate * 0.04));
        this.used = 0;
      }
    }
    return true;
  }
}
registerProcessor('microphone-capture', MicrophoneCapture);
