// Microphone capture for the call page: mono float samples at the audio
// context's rate in, 16-bit little-endian PCM (linear16) at the Settings'
// input rate out, posted to the page in frames of `frameMs`. When the two
// rates differ the samples are resampled by linear interpolation.

class PcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { targetRate, frameMs } = options.processorOptions;
    // Input samples per output sample. `sampleRate` is the context's rate.
    this.step = sampleRate / targetRate;
    this.position = 0;
    this.pending = new Float32Array(0);
    this.frame = new Int16Array(Math.round((targetRate * frameMs) / 1000));
    this.filled = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) return true;
    const data = new Float32Array(this.pending.length + channel.length);
    data.set(this.pending, 0);
    data.set(channel, this.pending.length);

    let position = this.position;
    while (position + 1 < data.length) {
      const index = Math.floor(position);
      const fraction = position - index;
      const sample = data[index] + (data[index + 1] - data[index]) * fraction;
      const clamped = Math.max(-1, Math.min(1, sample));
      this.frame[this.filled++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      if (this.filled === this.frame.length) {
        // Int16Array is in the platform's byte order, little-endian on every browser platform.
        const out = this.frame.slice(0);
        this.port.postMessage(out.buffer, [out.buffer]);
        this.filled = 0;
      }
      position += this.step;
    }
    const consumed = Math.floor(position);
    this.pending = data.slice(consumed);
    this.position = position - consumed;
    return true;
  }
}

registerProcessor("pcm-capture", PcmCapture);
