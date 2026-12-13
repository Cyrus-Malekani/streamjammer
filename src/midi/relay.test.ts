import { describe, expect, it } from 'vitest';
import { sanitizeRoomCode } from './relayClient';

describe('relayClient helpers', () => {
  it('sanitizes room codes safely', () => {
    expect(sanitizeRoomCode('  Stream_Jam-42!!  ')).toBe('stream_jam-42');
    expect(sanitizeRoomCode('   ')).toBe('');
    expect(sanitizeRoomCode('a'.repeat(80)).length).toBe(48);
  });
});
