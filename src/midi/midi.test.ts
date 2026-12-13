import { describe, expect, it } from 'vitest';
import { findDuplicateIds, getCcInfo, pickNextSafeCc } from './ccCatalog';

describe('ccCatalog', () => {
  it('marks sustain, volume, pan, and channel mode messages as vital', () => {
    expect(getCcInfo(64).safety).toBe('vital');
    expect(getCcInfo(64).name).toContain('Sustain');
    expect(getCcInfo(7).safety).toBe('vital');
    expect(getCcInfo(10).safety).toBe('vital');
    expect(getCcInfo(123).safety).toBe('vital');
  });

  it('marks undefined CCs like 20-31 and 102-119 as safe', () => {
    expect(getCcInfo(20).safety).toBe('safe');
    expect(getCcInfo(31).safety).toBe('safe');
    expect(getCcInfo(102).safety).toBe('safe');
    expect(getCcInfo(119).safety).toBe('safe');
  });

  it('picks the next unused safe CC on the same channel without colliding', () => {
    const used = [
      { channel: 1, cc: 20 },
      { channel: 1, cc: 21 },
      { channel: 2, cc: 22 },
    ];
    expect(pickNextSafeCc(used, 1)).toBe(22);
    expect(pickNextSafeCc(used, 2)).toBe(20);
  });

  it('detects duplicate (channel, cc) pairs across sliders', () => {
    const dupes = findDuplicateIds([
      { id: 'a', channel: 1, cc: 20 },
      { id: 'b', channel: 1, cc: 20 },
      { id: 'c', channel: 2, cc: 20 },
    ]);
    expect(dupes.has('a')).toBe(true);
    expect(dupes.has('b')).toBe(true);
    expect(dupes.has('c')).toBe(false);
  });
});
