import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RelayClient,
  resolveClipFileUrl,
  resolveClipUploadUrl,
  sanitizeRoomCode,
  type RelayCallbacks,
} from './relayClient';

describe('relayClient helpers', () => {
  it('sanitizes room codes safely', () => {
    expect(sanitizeRoomCode('  Stream_Jam-42!!  ')).toBe('stream_jam-42');
    expect(sanitizeRoomCode('   ')).toBe('');
    expect(sanitizeRoomCode('a'.repeat(80)).length).toBe(48);
  });
});

describe('relayClient keeps the host token out of URLs', () => {
  const token = 'ab12'.repeat(9);

  function stubBrowser() {
    const sockets: Array<{ url: string; protocols?: string[] }> = [];
    class FakeWebSocket {
      constructor(url: string, protocols?: string[]) {
        sockets.push({ url, protocols });
      }
      addEventListener() {}
      close() {}
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('window', {
      location: { protocol: 'https:', host: 'x.test', origin: 'https://x.test', pathname: '/jam/' },
    });
    return sockets;
  }

  const callbacks = { onStatus() {} } as unknown as RelayCallbacks;

  afterEach(() => vi.unstubAllGlobals());

  it('sends a saved token as a subprotocol', () => {
    const sockets = stubBrowser();
    new RelayClient(callbacks).connect('room', 'create', token);
    expect(sockets[0].url).toBe('wss://x.test/jam/ws?room=room&action=create');
    expect(sockets[0].protocols).toEqual(['streamlivejam', `token.${token}`]);
  });

  it('offers no token without a usable saved one', () => {
    const sockets = stubBrowser();
    new RelayClient(callbacks).connect('room', 'join');
    new RelayClient(callbacks).connect('room', 'create', 'not a token,');
    expect(sockets[0].protocols).toEqual(['streamlivejam']);
    expect(sockets[1].protocols).toEqual(['streamlivejam']);
  });

  it('builds clip URLs from the clip key', () => {
    stubBrowser();
    expect(resolveClipUploadUrl('room')).toBe('https://x.test/jam/api/clips?room=room');
    expect(resolveClipFileUrl('c1', 'room', 'k1', true)).toBe(
      'https://x.test/jam/api/clips/c1?room=room&key=k1&download=1',
    );
  });
});
