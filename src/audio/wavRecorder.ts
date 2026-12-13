import { MAX_CLIP_SECONDS } from '../config';

export { MAX_CLIP_SECONDS };
export const TARGET_SAMPLE_RATE = 44100;

export interface RecordedWavClip {
  wavBytes: Uint8Array;
  blob: Blob;
  durationMs: number;
  sampleRate: number;
  peaks: number[]; // 32 normalized bars 0..100
}

function writeAscii(view: DataView, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i) & 0xff);
  }
}

/**
 * Encodes mono float32 PCM samples (-1..1) into an Ableton-ready 16-bit PCM WAV file.
 */
export function encodeWavMono16(samples: Float32Array, sampleRate = TARGET_SAMPLE_RATE): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataByteLength = samples.length * bytesPerSample;

  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  // RIFF header
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, 'WAVE');

  // fmt chunk
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);

  // data chunk
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    const int16 = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    view.setInt16(offset, int16, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

/** Computes a compact array of normalized 0..100 peak amplitudes for waveform rendering. */
export function computeWaveformPeaks(samples: Float32Array, bars = 32): number[] {
  if (samples.length === 0 || bars <= 0) return Array(Math.max(0, bars)).fill(0);
  const blockSize = Math.max(1, Math.floor(samples.length / bars));
  const rawPeaks: number[] = [];
  let maxPeak = 0.001;

  for (let i = 0; i < bars; i++) {
    const start = i * blockSize;
    const end = i === bars - 1 ? samples.length : Math.min(samples.length, start + blockSize);
    let peak = 0;
    for (let j = start; j < end; j++) {
      const a = Math.abs(samples[j]);
      if (a > peak) peak = a;
    }
    rawPeaks.push(peak);
    if (peak > maxPeak) maxPeak = peak;
  }

  return rawPeaks.map((p) => Math.max(4, Math.min(100, Math.round((p / maxPeak) * 100))));
}

function mixToMono(audioBuffer: AudioBuffer): Float32Array {
  const len = audioBuffer.length;
  const numChannels = audioBuffer.numberOfChannels;
  if (numChannels === 1) {
    return new Float32Array(audioBuffer.getChannelData(0));
  }
  const out = new Float32Array(len);
  for (let ch = 0; ch < numChannels; ch++) {
    const data = audioBuffer.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      out[i] += data[i] / numChannels;
    }
  }
  return out;
}

async function decodeAndResampleToMono(rawBlob: Blob): Promise<{
  samples: Float32Array;
  sampleRate: number;
  durationMs: number;
}> {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const arrayBuf = await rawBlob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));

    // Clamp to MAX_CLIP_SECONDS just in case
    const clampedDurationSec = Math.min(decoded.duration, MAX_CLIP_SECONDS);

    if (typeof OfflineAudioContext !== 'undefined') {
      const targetFrames = Math.max(1, Math.round(clampedDurationSec * TARGET_SAMPLE_RATE));
      const offline = new OfflineAudioContext(1, targetFrames, TARGET_SAMPLE_RATE);
      const src = offline.createBufferSource();
      src.buffer = decoded;
      src.connect(offline.destination);
      src.start(0);
      const rendered = await offline.startRendering();
      const samples = new Float32Array(rendered.getChannelData(0));
      return {
        samples,
        sampleRate: TARGET_SAMPLE_RATE,
        durationMs: Math.round((samples.length / TARGET_SAMPLE_RATE) * 1000),
      };
    }

    const mono = mixToMono(decoded);
    const maxSamples = Math.min(mono.length, Math.round(clampedDurationSec * decoded.sampleRate));
    const trimmed = mono.subarray(0, maxSamples);
    return {
      samples: trimmed,
      sampleRate: decoded.sampleRate,
      durationMs: Math.round((trimmed.length / decoded.sampleRate) * 1000),
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

export interface MicRecorderCallbacks {
  onProgress: (elapsedMs: number, level: number) => void;
  onFinished: (clip: RecordedWavClip) => void;
  onError: (message: string) => void;
}

export class MicWavRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private meterCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private chunks: Blob[] = [];
  private startPerf = 0;
  private rafId: number | null = null;
  private maxTimer: number | null = null;
  private active = false;
  private callbacks: MicRecorderCallbacks;

  constructor(callbacks: MicRecorderCallbacks) {
    this.callbacks = callbacks;
  }

  isRecording(): boolean {
    return this.active;
  }

  async start(): Promise<boolean> {
    if (this.active) return false;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      this.callbacks.onError('Microphone recording is not supported in this browser.');
      return false;
    }

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      const msg =
        err instanceof Error && err.name === 'NotAllowedError'
          ? 'Microphone permission denied. Allow mic access in your browser and try again.'
          : 'Could not access microphone.';
      this.callbacks.onError(msg);
      return false;
    }

    this.chunks = [];
    const mimeCandidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
      'audio/ogg;codecs=opus',
    ];
    const mimeType = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m));

    try {
      this.recorder = mimeType
        ? new MediaRecorder(this.stream, { mimeType })
        : new MediaRecorder(this.stream);
    } catch {
      this.cleanupStream();
      this.callbacks.onError('Could not initialize audio recorder.');
      return false;
    }

    // Set up live input meter
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.meterCtx = new AudioCtx();
      const source = this.meterCtx.createMediaStreamSource(this.stream);
      this.analyser = this.meterCtx.createAnalyser();
      this.analyser.fftSize = 256;
      source.connect(this.analyser);
    } catch {
      // Meter is optional
    }

    this.recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        this.chunks.push(e.data);
      }
    };

    this.recorder.onstop = async () => {
      const blobType = this.recorder?.mimeType || 'audio/webm';
      const rawBlob = new Blob(this.chunks, { type: blobType });
      this.cleanupAll();

      if (rawBlob.size === 0) {
        this.callbacks.onError('Recording was empty. Try holding a bit longer.');
        return;
      }

      try {
        const { samples, sampleRate, durationMs } = await decodeAndResampleToMono(rawBlob);
        if (durationMs < 120) {
          this.callbacks.onError('Recording was too short. Try recording at least a moment.');
          return;
        }
        const wavBytes = encodeWavMono16(samples, sampleRate);
        const peaks = computeWaveformPeaks(samples, 32);
        const blob = new Blob([wavBytes.buffer as ArrayBuffer], { type: 'audio/wav' });
        this.callbacks.onFinished({
          wavBytes,
          blob,
          durationMs,
          sampleRate,
          peaks,
        });
      } catch {
        this.callbacks.onError('Failed to convert recording to WAV. Please try again.');
      }
    };

    this.active = true;
    this.startPerf = performance.now();
    this.recorder.start(150);

    const meterBuf = this.analyser ? new Uint8Array(this.analyser.fftSize) : null;
    const tick = () => {
      if (!this.active) return;
      const elapsed = Math.min(MAX_CLIP_SECONDS * 1000, performance.now() - this.startPerf);
      let level = 0;
      if (this.analyser && meterBuf) {
        this.analyser.getByteTimeDomainData(meterBuf);
        let peak = 0;
        for (let i = 0; i < meterBuf.length; i++) {
          const v = Math.abs(meterBuf[i] - 128) / 128;
          if (v > peak) peak = v;
        }
        level = Math.min(1, peak * 1.6);
      }
      this.callbacks.onProgress(elapsed, level);
      this.rafId = requestAnimationFrame(tick);
    };
    tick();

    this.maxTimer = window.setTimeout(() => {
      this.stop();
    }, MAX_CLIP_SECONDS * 1000);

    return true;
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.maxTimer !== null) {
      window.clearTimeout(this.maxTimer);
      this.maxTimer = null;
    }
    if (this.recorder && this.recorder.state !== 'inactive') {
      try {
        this.recorder.stop();
      } catch {
        this.cleanupAll();
      }
    } else {
      this.cleanupAll();
    }
  }

  cancel(): void {
    this.active = false;
    if (this.recorder) {
      this.recorder.onstop = null;
      if (this.recorder.state !== 'inactive') {
        try {
          this.recorder.stop();
        } catch {
          // Ignore
        }
      }
    }
    this.cleanupAll();
  }

  private cleanupStream(): void {
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
  }

  private cleanupAll(): void {
    this.active = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.maxTimer !== null) {
      window.clearTimeout(this.maxTimer);
      this.maxTimer = null;
    }
    this.cleanupStream();
    if (this.meterCtx) {
      void this.meterCtx.close().catch(() => {});
      this.meterCtx = null;
      this.analyser = null;
    }
    this.recorder = null;
    this.chunks = [];
  }
}
