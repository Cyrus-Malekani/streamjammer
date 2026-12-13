import { describe, expect, it } from 'vitest';
import { computeWaveformPeaks, encodeWavMono16 } from './wavRecorder';

describe('wavRecorder encoder', () => {
  it('encodes valid 16-bit PCM mono RIFF/WAVE bytes', () => {
    const samples = new Float32Array([0, 0.5, 1.0, -1.0, -0.5, 0]);
    const wav = encodeWavMono16(samples, 44100);
    const view = new DataView(wav.buffer);

    expect(wav.length).toBe(44 + samples.length * 2);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe('RIFF');
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe('WAVE');
    expect(String.fromCharCode(...wav.slice(12, 16))).toBe('fmt ');
    expect(String.fromCharCode(...wav.slice(36, 40))).toBe('data');

    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // Mono
    expect(view.getUint32(24, true)).toBe(44100); // Sample rate
    expect(view.getUint16(34, true)).toBe(16); // Bits per sample
    expect(view.getUint32(40, true)).toBe(samples.length * 2);

    // Check peak samples: 1.0 -> 32767, -1.0 -> -32768
    expect(view.getInt16(44 + 4, true)).toBe(32767);
    expect(view.getInt16(44 + 6, true)).toBe(-32768);
  });

  it('computes normalized 0..100 waveform peaks', () => {
    const samples = new Float32Array(64);
    samples[5] = 0.25;
    samples[50] = 1.0;
    const peaks = computeWaveformPeaks(samples, 8);
    expect(peaks.length).toBe(8);
    expect(Math.max(...peaks)).toBe(100);
    expect(Math.min(...peaks)).toBeGreaterThanOrEqual(4);
  });
});
