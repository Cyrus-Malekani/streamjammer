export type CcSafety = 'safe' | 'standard' | 'vital';

export interface CcInfo {
  cc: number;
  name: string;
  safety: CcSafety;
  note?: string;
}

const CC_NAMES: Record<number, { name: string; safety: CcSafety; note?: string }> = {
  0: { name: 'Bank Select (MSB)', safety: 'vital', note: 'Changes instrument patches/banks' },
  1: { name: 'Modulation Wheel', safety: 'standard', note: 'Common synth vibrato/modulation' },
  2: { name: 'Breath Controller', safety: 'standard' },
  3: { name: 'Undefined (Free)', safety: 'safe' },
  4: { name: 'Foot Controller', safety: 'standard' },
  5: { name: 'Portamento Time', safety: 'standard' },
  6: { name: 'Data Entry (MSB)', safety: 'vital', note: 'Used by RPN/NRPN parameter edits' },
  7: { name: 'Channel Volume', safety: 'vital', note: 'Controls track/instrument volume' },
  8: { name: 'Balance', safety: 'standard' },
  9: { name: 'Undefined (Free)', safety: 'safe' },
  10: { name: 'Pan', safety: 'vital', note: 'Controls stereo panning' },
  11: { name: 'Expression', safety: 'vital', note: 'Often wired to dynamic volume' },
  12: { name: 'Effect Control 1', safety: 'standard' },
  13: { name: 'Effect Control 2', safety: 'standard' },
  14: { name: 'Undefined (Free)', safety: 'safe' },
  15: { name: 'Undefined (Free)', safety: 'safe' },
  16: { name: 'General Purpose 1', safety: 'standard' },
  17: { name: 'General Purpose 2', safety: 'standard' },
  18: { name: 'General Purpose 3', safety: 'standard' },
  19: { name: 'General Purpose 4', safety: 'standard' },
  32: { name: 'Bank Select (LSB)', safety: 'vital', note: 'Changes instrument patches/banks' },
  38: { name: 'Data Entry (LSB)', safety: 'vital', note: 'Used by RPN/NRPN parameter edits' },
  64: { name: 'Sustain Pedal', safety: 'vital', note: 'Damper/sustain pedal on/off' },
  65: { name: 'Portamento On/Off', safety: 'vital', note: 'Switches glide on/off' },
  66: { name: 'Sostenuto Pedal', safety: 'vital', note: 'Holds currently pressed notes' },
  67: { name: 'Soft Pedal', safety: 'vital', note: 'Una corda / soft pedal' },
  68: { name: 'Legato Footswitch', safety: 'vital', note: 'Switches legato mode' },
  69: { name: 'Hold 2', safety: 'vital', note: 'Extends note release' },
  70: { name: 'Sound Variation', safety: 'standard' },
  71: { name: 'Filter Resonance', safety: 'standard', note: 'Timbre / harmonic intensity' },
  72: { name: 'Release Time', safety: 'standard' },
  73: { name: 'Attack Time', safety: 'standard' },
  74: { name: 'Filter Cutoff', safety: 'standard', note: 'Brightness / low-pass cutoff' },
  75: { name: 'Decay Time', safety: 'standard' },
  76: { name: 'Vibrato Rate', safety: 'standard' },
  77: { name: 'Vibrato Depth', safety: 'standard' },
  78: { name: 'Vibrato Delay', safety: 'standard' },
  79: { name: 'Sound Controller 10', safety: 'standard' },
  80: { name: 'General Purpose 5', safety: 'standard' },
  81: { name: 'General Purpose 6', safety: 'standard' },
  82: { name: 'General Purpose 7', safety: 'standard' },
  83: { name: 'General Purpose 8', safety: 'standard' },
  84: { name: 'Portamento Control', safety: 'standard' },
  91: { name: 'Reverb Depth', safety: 'standard' },
  92: { name: 'Tremolo Depth', safety: 'standard' },
  93: { name: 'Chorus Depth', safety: 'standard' },
  94: { name: 'Detune / Celeste', safety: 'standard' },
  95: { name: 'Phaser Depth', safety: 'standard' },
  96: { name: 'Data Increment', safety: 'vital', note: 'RPN/NRPN increment' },
  97: { name: 'Data Decrement', safety: 'vital', note: 'RPN/NRPN decrement' },
  98: { name: 'NRPN (LSB)', safety: 'vital', note: 'Non-registered parameter number' },
  99: { name: 'NRPN (MSB)', safety: 'vital', note: 'Non-registered parameter number' },
  100: { name: 'RPN (LSB)', safety: 'vital', note: 'Registered parameter number' },
  101: { name: 'RPN (MSB)', safety: 'vital', note: 'Registered parameter number' },
  120: { name: 'All Sound Off', safety: 'vital', note: 'Channel mode message — mutes sound' },
  121: { name: 'Reset All Controllers', safety: 'vital', note: 'Channel mode message — resets CCs' },
  122: { name: 'Local Control', safety: 'vital', note: 'Channel mode message' },
  123: { name: 'All Notes Off', safety: 'vital', note: 'Channel mode message — kills notes' },
  124: { name: 'Omni Mode Off', safety: 'vital', note: 'Channel mode message' },
  125: { name: 'Omni Mode On', safety: 'vital', note: 'Channel mode message' },
  126: { name: 'Mono Mode On', safety: 'vital', note: 'Channel mode message' },
  127: { name: 'Poly Mode On', safety: 'vital', note: 'Channel mode message' },
};

/** Recommended undefined MIDI CCs that never collide with sustain, volume, pan, or channel modes. */
export const SAFE_UNDEFINED_CCS: readonly number[] = [
  20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
  102, 103, 104, 105, 106, 107, 108, 109, 110, 111,
  112, 113, 114, 115, 116, 117, 118, 119,
  85, 86, 87, 88, 89, 90, 14, 15, 3, 9,
];

const SAFE_SET = new Set<number>(SAFE_UNDEFINED_CCS);

export function getCcInfo(cc: number): CcInfo {
  const clamped = Math.max(0, Math.min(127, Math.round(cc)));
  const explicit = CC_NAMES[clamped];
  if (explicit) {
    return { cc: clamped, ...explicit };
  }
  if (SAFE_SET.has(clamped)) {
    return {
      cc: clamped,
      name: 'Undefined (Safe)',
      safety: 'safe',
      note: 'Unassigned by MIDI spec — ideal for Ableton MIDI Map',
    };
  }
  // CCs 33..63 are LSB companions for 1..31
  if (clamped >= 33 && clamped <= 63) {
    const msb = clamped - 32;
    const msbInfo = CC_NAMES[msb];
    if (msbInfo?.safety === 'vital') {
      return {
        cc: clamped,
        name: `${msbInfo.name.replace(' (MSB)', '')} (LSB)`,
        safety: 'vital',
        note: `14-bit LSB pair for CC ${msb}`,
      };
    }
    return {
      cc: clamped,
      name: `LSB for CC ${msb}`,
      safety: 'standard',
      note: `Fine-resolution pair for CC ${msb}`,
    };
  }
  return { cc: clamped, name: 'Undefined (Safe)', safety: 'safe' };
}

export const ALL_CC_INFOS: readonly CcInfo[] = Array.from({ length: 128 }, (_, i) => getCcInfo(i));

export function pickNextSafeCc(
  used: ReadonlyArray<{ channel: number; cc: number }>,
  channel: number,
): number {
  const usedOnChannel = new Set(used.filter((u) => u.channel === channel).map((u) => u.cc));
  for (const candidate of SAFE_UNDEFINED_CCS) {
    if (!usedOnChannel.has(candidate)) {
      return candidate;
    }
  }
  for (let cc = 0; cc <= 119; cc++) {
    if (!usedOnChannel.has(cc)) {
      return cc;
    }
  }
  return 20;
}

export function findDuplicateIds(
  sliders: ReadonlyArray<{ id: string; channel: number; cc: number }>,
): Set<string> {
  const groups = new Map<string, string[]>();
  for (const s of sliders) {
    const key = `${s.channel}:${s.cc}`;
    const list = groups.get(key) ?? [];
    list.push(s.id);
    groups.set(key, list);
  }
  const duplicates = new Set<string>();
  for (const ids of groups.values()) {
    if (ids.length > 1) {
      for (const id of ids) duplicates.add(id);
    }
  }
  return duplicates;
}
