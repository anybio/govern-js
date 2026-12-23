// Raw audio for the call driver: 16-bit little-endian mono PCM (linear16),
// cut into fixed frames and sent at real-time pace.
//
// The platform's message flow asks for audio streamed continuously once the
// settings are applied, and end-of-turn detection reads the silence after an
// utterance. So the driver never stops sending: between utterances it sends
// frames of silence at the same pace.

export const BYTES_PER_SAMPLE = 2;
/** One frame of audio: 20 ms. At 24 kHz that is 480 samples, 960 bytes. */
export const DEFAULT_FRAME_MS = 20;

/** Bytes in one frame of `frameMs` at `sampleRate`. */
export function frameBytes(sampleRate: number, frameMs: number = DEFAULT_FRAME_MS): number {
  const samples = (sampleRate * frameMs) / 1000;
  if (!Number.isInteger(samples) || samples <= 0) {
    throw new Error(`${frameMs} ms at ${sampleRate} Hz is not a whole number of samples.`);
  }
  return samples * BYTES_PER_SAMPLE;
}

/** Milliseconds of audio in `bytes` of linear16 at `sampleRate`. */
export function pcmDurationMs(bytes: number, sampleRate: number): number {
  return (bytes / BYTES_PER_SAMPLE / sampleRate) * 1000;
}

/**
 * Cuts PCM into frames of exactly `size` bytes. The last frame is padded
 * with silence, so every frame carries the same duration and the pacing
 * stays exact.
 */
export function chunkPcm(pcm: Uint8Array, size: number): Uint8Array[] {
  if (size <= 0 || size % BYTES_PER_SAMPLE !== 0) throw new Error("A frame must hold a whole number of 16-bit samples.");
  if (pcm.length % BYTES_PER_SAMPLE !== 0) throw new Error("linear16 audio must hold a whole number of 16-bit samples.");
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < pcm.length; offset += size) {
    const frame = new Uint8Array(size);
    frame.set(pcm.subarray(offset, Math.min(offset + size, pcm.length)));
    frames.push(frame);
  }
  return frames;
}

/**
 * The PCM samples of a response the text-to-speech endpoint returned. With
 * `container=none` that is the body itself; a RIFF/WAVE body is unwrapped to
 * its `data` chunk, so the cache never holds a header that would be streamed
 * as audio.
 */
export function pcmFromSpeech(body: Uint8Array): Uint8Array {
  if (body.length < 12 || ascii(body, 0, 4) !== "RIFF" || ascii(body, 8, 4) !== "WAVE") {
    return body.length % BYTES_PER_SAMPLE === 0 ? body : body.subarray(0, body.length - 1);
  }
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let offset = 12;
  while (offset + 8 <= body.length) {
    const id = ascii(body, offset, 4);
    const size = view.getUint32(offset + 4, true);
    if (id === "data") {
      const end = Math.min(offset + 8 + size, body.length);
      const data = body.subarray(offset + 8, end);
      return data.length % BYTES_PER_SAMPLE === 0 ? data : data.subarray(0, data.length - 1);
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error("The speech response is a WAVE file with no data chunk.");
}

/** A 44-byte RIFF/WAVE header for linear16 mono, so saved agent audio opens in any player. */
export function wavHeader(dataBytes: number, sampleRate: number): Uint8Array {
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const write = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) header[offset + i] = text.charCodeAt(i);
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * BYTES_PER_SAMPLE, true); // byte rate
  view.setUint16(32, BYTES_PER_SAMPLE, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  write(36, "data");
  view.setUint32(40, dataBytes, true);
  return header;
}

export function wavFile(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const out = new Uint8Array(44 + pcm.length);
  out.set(wavHeader(pcm.length, sampleRate), 0);
  out.set(pcm, 44);
  return out;
}

export interface Clock {
  /** Monotonic milliseconds. */
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
};

interface Utterance {
  frames: Uint8Array[];
  next: number;
  done: () => void;
  startedAt: number | null;
  onStart?: (at: number) => void;
}

/**
 * Sends one frame every `frameMs` from start to stop: the next frame of the
 * utterance being spoken, or silence. Each frame is due at
 * `start + n * frameMs`, so a late timer is made up on the next frame and
 * the stream never drifts from real time.
 */
export class AudioPump {
  readonly frameMs: number;
  readonly frameSize: number;
  /** Frames sent so far, utterance and silence. */
  sent = 0;
  private readonly clock: Clock;
  private readonly send: (frame: Uint8Array) => void;
  private readonly silence: Uint8Array;
  private readonly queue: Utterance[] = [];
  private running = false;
  private loop: Promise<void> | null = null;
  private startedAt = 0;

  constructor(options: { sampleRate: number; frameMs?: number; clock?: Clock; send: (frame: Uint8Array) => void }) {
    this.frameMs = options.frameMs ?? DEFAULT_FRAME_MS;
    this.frameSize = frameBytes(options.sampleRate, this.frameMs);
    this.clock = options.clock ?? realClock;
    this.send = options.send;
    this.silence = new Uint8Array(this.frameSize);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.startedAt = this.clock.now();
    this.loop = this.run();
  }

  /**
   * Queues an utterance after any already queued. Resolves when its last
   * frame has been sent; `onStart` is told when its first frame goes.
   */
  speak(pcm: Uint8Array, onStart?: (at: number) => void): Promise<void> {
    const frames = chunkPcm(pcm, this.frameSize);
    return new Promise((done) => {
      if (frames.length === 0) return done();
      this.queue.push({ frames, next: 0, done, startedAt: null, ...(onStart ? { onStart } : {}) });
    });
  }

  /** True while an utterance is queued or being sent. */
  get speaking(): boolean {
    return this.queue.length > 0;
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
    // Whatever was still queued will never be sent; let its callers go.
    for (const utterance of this.queue.splice(0)) utterance.done();
  }

  private async run(): Promise<void> {
    while (this.running) {
      const due = this.startedAt + this.sent * this.frameMs;
      const wait = due - this.clock.now();
      if (wait > 0) await this.clock.sleep(wait);
      if (!this.running) return;
      this.send(this.nextFrame());
      this.sent += 1;
    }
  }

  private nextFrame(): Uint8Array {
    const current = this.queue[0];
    if (!current) return this.silence;
    if (current.startedAt === null) {
      current.startedAt = this.clock.now();
      current.onStart?.(current.startedAt);
    }
    const frame = current.frames[current.next]!;
    current.next += 1;
    if (current.next >= current.frames.length) {
      this.queue.shift();
      current.done();
    }
    return frame;
  }
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}
