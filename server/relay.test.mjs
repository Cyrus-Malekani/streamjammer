import { readConfig } from './config.mjs';
import { describe, expect, it } from 'vitest';
import net from 'node:net';
import WebSocket from 'ws';
import { createRelayServer } from './relay.mjs';

function nextMessage(ws, predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS message')), timeoutMs);
    const handler = (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (!predicate || predicate(msg)) {
        clearTimeout(timer);
        ws.off('message', handler);
        resolve(msg);
      }
    };
    ws.on('message', handler);
  });
}

function makeTinyWavBuffer() {
  const buf = Buffer.alloc(48);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(40, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(44100, 24);
  buf.writeUInt32LE(88200, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(4, 40);
  return buf;
}

describe('Host/Guest WebSocket relay & WAV clips API', () => {
  it('enforces host permissions, hides MIDI CCs from guests, and drops guest CC when disabled', async () => {
    const { httpServer } = createRelayServer();
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const host = new WebSocket(`ws://127.0.0.1:${port}/ws?room=live-jam&action=create`);
      const hostWelcome = await nextMessage(host, (m) => m.t === 'welcome');
      expect(hostWelcome.role).toBe('host');
      expect(typeof hostWelcome.hostToken).toBe('string');
      expect(hostWelcome.enabled).toBe(true);
      expect(hostWelcome.micEnabled).toBe(true);

      host.send(
        JSON.stringify({
          t: 'config',
          sliders: [{ id: 's1', name: 'Filter Sweep', channel: 2, cc: 24, value: 64 }],
        }),
      );

      const guest = new WebSocket(`ws://127.0.0.1:${port}/ws?room=live-jam&action=join`);
      const guestWelcome = await nextMessage(guest, (m) => m.t === 'welcome');
      expect(guestWelcome.role).toBe('guest');
      expect(guestWelcome.hostToken).toBeUndefined();
      expect(guestWelcome.sliders).toEqual([{ id: 's1', name: 'Filter Sweep', value: 64 }]);

      const hijacker = new WebSocket(`ws://127.0.0.1:${port}/ws?room=live-jam&action=create`);
      const errMsg = await nextMessage(hijacker, (m) => m.t === 'error');
      expect(errMsg.code).toBe('ROOM_TAKEN');

      const ccToHostP = nextMessage(host, (m) => m.t === 'cc');
      guest.send(JSON.stringify({ t: 'cc', sliderId: 's1', channel: 1, cc: 64, value: 105 }));
      const ccAtHost = await ccToHostP;
      expect(ccAtHost.channel).toBe(2);
      expect(ccAtHost.cc).toBe(24);
      expect(ccAtHost.value).toBe(105);

      const disabledP = nextMessage(guest, (m) => m.t === 'enabled' && m.enabled === false);
      host.send(
        JSON.stringify({
          t: 'set_enabled',
          enabled: false,
          disabledMessage: 'Watch the drop!',
        }),
      );
      const disabledMsg = await disabledP;
      expect(disabledMsg.enabled).toBe(false);
      expect(disabledMsg.disabledMessage).toBe('Watch the drop!');

      let receivedWhileDisabled = false;
      const ccSpy = (raw) => {
        const m = JSON.parse(raw.toString('utf8'));
        if (m.t === 'cc') receivedWhileDisabled = true;
      };
      host.on('message', ccSpy);
      guest.send(JSON.stringify({ t: 'cc', sliderId: 's1', value: 12 }));
      await new Promise((r) => setTimeout(r, 80));
      host.off('message', ccSpy);
      expect(receivedWhileDisabled).toBe(false);

      const reenableP = nextMessage(guest, (m) => m.t === 'enabled' && m.enabled === true);
      host.send(JSON.stringify({ t: 'set_enabled', enabled: true }));
      await reenableP;

      const ccAfterEnableP = nextMessage(host, (m) => m.t === 'cc');
      guest.send(JSON.stringify({ t: 'cc', sliderId: 's1', value: 88 }));
      const ccAfterEnable = await ccAfterEnableP;
      expect(ccAfterEnable.value).toBe(88);

      host.close();
      guest.close();
      hijacker.close();
    } finally {
      await new Promise((resolve) => httpServer.close(resolve));
    }
  });

  it('handles WAV voice clip uploads, host-only downloads, micEnabled lock, and deletion', async () => {
    const { httpServer } = createRelayServer(readConfig({ BASE_PATH: '/jam' }));
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const host = new WebSocket(`ws://127.0.0.1:${port}/ws?room=mic-room&action=create`);
      const hw = await nextMessage(host, (m) => m.t === 'welcome');
      const token = hw.hostToken;

      const wav = makeTinyWavBuffer();

      // 1. Invalid non-WAV rejected with 400
      const badRes = await fetch(`http://127.0.0.1:${port}/api/clips?room=mic-room`, {
        method: 'POST',
        body: Buffer.from('not a wav file'),
      });
      expect(badRes.status).toBe(400);

      // 2. Guest uploads valid WAV -> 201 + host notified via WS
      const clipAddedP = nextMessage(host, (m) => m.t === 'clip_added');
      const upRes = await fetch(`http://127.0.0.1:${port}/jam/api/clips?room=mic-room`, {
        method: 'POST',
        headers: {
          'Content-Type': 'audio/wav',
          'X-Clip-Label': encodeURIComponent('Hey Yo!'),
          'X-Clip-Duration': '2400',
          'X-Clip-Peaks': '10,50,90,40',
        },
        body: wav,
      });
      expect(upRes.status).toBe(201);
      const added = await clipAddedP;
      expect(added.clip.filename).toBe('01-hey-yo.wav');
      expect(added.clip.label).toBe('Hey Yo!');
      expect(added.clip.fromRole).toBe('guest');

      // 3. Unauthorized download fails (403)
      const unauthGet = await fetch(
        `http://127.0.0.1:${port}/jam/api/clips/${added.clip.id}?room=mic-room`,
      );
      expect(unauthGet.status).toBe(403);

      // 4. Host download succeeds with exact WAV bytes
      const hostGet = await fetch(
        `http://127.0.0.1:${port}/jam/api/clips/${added.clip.id}?room=mic-room&token=${token}`,
      );
      expect(hostGet.status).toBe(200);
      expect(hostGet.headers.get('content-type')).toBe('audio/wav');
      const downloadedBuf = Buffer.from(await hostGet.arrayBuffer());
      expect(downloadedBuf.equals(wav)).toBe(true);

      // 5. Host disables Guest Mic -> Guest upload gets 403, Host upload still gets 201
      const micOffP = nextMessage(host, (m) => m.t === 'mic_enabled' && m.micEnabled === false);
      host.send(JSON.stringify({ t: 'set_mic_enabled', micEnabled: false }));
      await micOffP;

      const blockedGuestUp = await fetch(`http://127.0.0.1:${port}/api/clips?room=mic-room`, {
        method: 'POST',
        body: wav,
      });
      expect(blockedGuestUp.status).toBe(403);

      const hostUp = await fetch(
        `http://127.0.0.1:${port}/api/clips?room=mic-room&token=${token}`,
        {
          method: 'POST',
          headers: { 'X-Clip-Label': 'Host Take' },
          body: wav,
        },
      );
      expect(hostUp.status).toBe(201);

      // 6. Host deletes clip -> clip_deleted broadcast and 404 on subsequent fetch
      const delP = nextMessage(host, (m) => m.t === 'clip_deleted' && m.clipId === added.clip.id);
      host.send(JSON.stringify({ t: 'delete_clip', clipId: added.clip.id }));
      await delP;

      const afterDel = await fetch(
        `http://127.0.0.1:${port}/api/clips/${added.clip.id}?room=mic-room&token=${token}`,
      );
      expect(afterDel.status).toBe(404);

      host.close();
    } finally {
      await new Promise((resolve) => httpServer.close(resolve));
    }
  });
});

async function startRelay(overrides = {}) {
  const { httpServer } = createRelayServer({ ...readConfig({}), ...overrides });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  return {
    port,
    http: `http://127.0.0.1:${port}`,
    ws: `ws://127.0.0.1:${port}/ws`,
    close: () =>
      new Promise((resolve) => {
        httpServer.closeAllConnections();
        httpServer.close(resolve);
      }),
  };
}

function rawRequest(port, requestText) {
  return new Promise((resolve, reject) => {
    let reply = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(requestText));
    socket.setTimeout(1000, () => socket.destroy(new Error('No reply')));
    socket.on('data', (chunk) => (reply += chunk));
    socket.on('end', () => resolve(reply));
    socket.on('error', reject);
  });
}

describe('Relay crash resistance', () => {
  it('survives an oversized message on a connection rejected early', async () => {
    const relay = await startRelay();
    try {
      const bad = new WebSocket(relay.ws);
      bad.on('error', () => {});
      bad.on('open', () => bad.send('x'.repeat(20 * 1024)));
      await new Promise((resolve) => bad.on('close', resolve));
      await new Promise((r) => setTimeout(r, 50));
      expect((await fetch(`${relay.http}/health`)).status).toBe(200);
    } finally {
      await relay.close();
    }
  });

  it('ignores a malformed Host header on HTTP and WebSocket requests', async () => {
    const relay = await startRelay();
    try {
      const reply = await rawRequest(
        relay.port,
        'GET /health HTTP/1.1\r\nHost: [\r\nConnection: close\r\n\r\n',
      );
      expect(reply).toContain('200 OK');

      const ws = new WebSocket(`${relay.ws}?room=odd-host&action=create`, {
        headers: { Host: '[' },
      });
      expect((await nextMessage(ws, (m) => m.t === 'welcome')).role).toBe('host');
      ws.close();
    } finally {
      await relay.close();
    }
  });

  it('rejects a malformed request URL without crashing', async () => {
    const relay = await startRelay();
    try {
      const reply = await rawRequest(
        relay.port,
        'GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n',
      );
      expect(reply).toContain('400 Bad Request');

      const code = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${relay.port}//[`);
        ws.on('close', resolve);
        ws.on('error', reject);
      });
      expect(code).toBe(1008);
    } finally {
      await relay.close();
    }
  });
});
