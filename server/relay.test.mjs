import { readConfig } from './config.mjs';
import { describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import WebSocket from 'ws';
import { claimCap, createClaimRegistry, createRelayServer } from './relay.mjs';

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
        `http://127.0.0.1:${port}/jam/api/clips/${added.clip.id}?room=mic-room&key=${added.clip.key}`,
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

      const hostUp = await fetch(`http://127.0.0.1:${port}/api/clips?room=mic-room`, {
        method: 'POST',
        headers: { 'X-Clip-Label': 'Host Take', 'X-Host-Token': token },
        body: wav,
      });
      expect(hostUp.status).toBe(201);

      // 6. Host deletes clip -> clip_deleted broadcast and 404 on subsequent fetch
      const delP = nextMessage(host, (m) => m.t === 'clip_deleted' && m.clipId === added.clip.id);
      host.send(JSON.stringify({ t: 'delete_clip', clipId: added.clip.id }));
      await delP;

      const afterDel = await fetch(
        `http://127.0.0.1:${port}/api/clips/${added.clip.id}?room=mic-room&key=${added.clip.key}`,
      );
      expect(afterDel.status).toBe(404);

      host.close();
    } finally {
      await new Promise((resolve) => httpServer.close(resolve));
    }
  });
});

async function startRelay(overrides = {}) {
  const { httpServer, wss } = createRelayServer({ ...readConfig({}), ...overrides });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  return {
    port,
    http: `http://127.0.0.1:${port}`,
    ws: `ws://127.0.0.1:${port}/ws`,
    close: () =>
      new Promise((resolve) => {
        for (const socket of wss.clients) socket.terminate();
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const protocolsFor = (token) => (token ? ['streamlivejam', `token.${token}`] : []);

async function connect(relay, query, token) {
  const ws = new WebSocket(`${relay.ws}?${query}`, protocolsFor(token));
  const welcome = await nextMessage(ws, (m) => m.t === 'welcome');
  return { ws, welcome };
}

async function disconnect(ws) {
  ws.close();
  await new Promise((resolve) => ws.on('close', resolve));
  await sleep(10); // let the relay process the close
}

function closeCode(relay, query, token) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${relay.ws}?${query}`, protocolsFor(token));
    ws.on('close', resolve);
    ws.on('message', (raw) => JSON.parse(String(raw)).t === 'welcome' && resolve('accepted'));
  });
}

/** Start an upload, run `meanwhile` once the relay is waiting for the rest of the body. */
async function uploadWhile(relay, path, meanwhile) {
  const wav = makeTinyWavBuffer();
  const req = http.request(`${relay.http}${path}`, {
    method: 'POST',
    headers: { 'Content-Length': wav.length },
  });
  const status = new Promise((resolve, reject) => {
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
  });
  req.write(wav.subarray(0, 10));
  await sleep(50);
  await meanwhile();
  req.end(wav.subarray(10));
  return status;
}

describe('Rejected connections', () => {
  it('lets an empty room expire after a ROOM_TAKEN rejection', async () => {
    const relay = await startRelay({ emptyRoomGraceMs: 80 });
    try {
      const host = await connect(relay, 'room=taken-room&action=create');
      await disconnect(host.ws);
      expect(await closeCode(relay, 'room=taken-room&action=create')).toBe(1008);
      await sleep(150);
      const guest = await connect(relay, 'room=taken-room&action=join');
      expect(guest.welcome.enabled).toBe(false);
      guest.ws.close();
    } finally {
      await relay.close();
    }
  });

  it('does not change a full room when a create is turned away', async () => {
    const relay = await startRelay({ maxPeers: 2 });
    try {
      const a = await connect(relay, 'room=full-room&action=join');
      const b = await connect(relay, 'room=full-room&action=join');
      expect(await closeCode(relay, 'room=full-room&action=create')).toBe(1013);
      await disconnect(b.ws);
      const c = await connect(relay, 'room=full-room&action=join');
      expect(c.welcome.enabled).toBe(false);
      a.ws.close();
      c.ws.close();
    } finally {
      await relay.close();
    }
  });
});

describe('Clip upload re-check', () => {
  it('refuses a guest clip if the mic was disabled during the upload', async () => {
    const relay = await startRelay();
    try {
      const host = await connect(relay, 'room=race-mic&action=create');
      const status = await uploadWhile(relay, '/api/clips?room=race-mic', async () => {
        const off = nextMessage(host.ws, (m) => m.t === 'mic_enabled');
        host.ws.send(JSON.stringify({ t: 'set_mic_enabled', micEnabled: false }));
        await off;
      });
      expect(status).toBe(403);
      host.ws.close();
    } finally {
      await relay.close();
    }
  });

  it('refuses a clip if the room was removed during the upload', async () => {
    const relay = await startRelay({ emptyRoomGraceMs: 20 });
    try {
      const host = await connect(relay, 'room=race-gone&action=create');
      const status = await uploadWhile(relay, '/api/clips?room=race-gone', async () => {
        await disconnect(host.ws);
        await sleep(60);
      });
      expect(status).toBe(404);
    } finally {
      await relay.close();
    }
  });
});

describe('Claimed room codes', () => {
  async function abandonRoom(relay, room) {
    const host = await connect(relay, `room=${room}&action=create`);
    await disconnect(host.ws);
    await sleep(60);
    return host.welcome.hostToken;
  }

  it('lets only the token holder reclaim a cleaned-up room', async () => {
    const relay = await startRelay({ emptyRoomGraceMs: 20 });
    try {
      const token = await abandonRoom(relay, 'claimed-room');
      expect(await closeCode(relay, 'room=claimed-room&action=create')).toBe(1008);
      const back = await connect(relay, 'room=claimed-room&action=create', token);
      expect(back.welcome.role).toBe('host');
      expect(back.welcome.enabled).toBe(true);
      back.ws.close();
    } finally {
      await relay.close();
    }
  });

  it('keeps the claim when a guest recreates the room first', async () => {
    const relay = await startRelay({ emptyRoomGraceMs: 20 });
    try {
      const token = await abandonRoom(relay, 'guest-first');
      const guest = await connect(relay, 'room=guest-first&action=join');
      expect(await closeCode(relay, 'room=guest-first&action=create')).toBe(1008);
      const enabled = nextMessage(guest.ws, (m) => m.t === 'enabled');
      const back = await connect(relay, 'room=guest-first&action=create', token);
      expect(back.welcome.role).toBe('host');
      expect(back.welcome.enabled).toBe(true);
      expect(back.welcome.micEnabled).toBe(true);
      expect(back.welcome.sliders).toHaveLength(1);
      expect((await enabled).enabled).toBe(true);
      guest.ws.close();
      back.ws.close();
    } finally {
      await relay.close();
    }
  });

  async function floodClaims(relay, count) {
    for (let done = 0; done < count; done += 50) {
      const batch = Array.from({ length: 50 }, (_, i) =>
        connect(relay, `room=flood-${done + i}&action=create`),
      );
      for (const { ws } of await Promise.all(batch)) ws.close();
      await sleep(20);
    }
  }

  it('survives a flood of new claims, cleaned up or guest-recreated', async () => {
    const relay = await startRelay({ emptyRoomGraceMs: 1 });
    try {
      await abandonRoom(relay, 'flood-victim');
      await abandonRoom(relay, 'flood-visited');
      const guest = await connect(relay, 'room=flood-visited&action=join');
      await floodClaims(relay, 1050);
      expect(await closeCode(relay, 'room=flood-victim&action=create')).toBe(1008);
      expect(await closeCode(relay, 'room=flood-visited&action=create')).toBe(1008);
      guest.ws.close();
    } finally {
      await relay.close();
    }
  }, 20_000);

  it('does not let a guest visit extend a claim', async () => {
    const relay = await startRelay({ emptyRoomGraceMs: 20 });
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      await abandonRoom(relay, 'visit-room');
      clock.mockReturnValue(start + 23 * 3_600_000);
      const guest = await connect(relay, 'room=visit-room&action=join');
      await disconnect(guest.ws);
      clock.mockReturnValue(start + 25 * 3_600_000);
      expect(await closeCode(relay, 'room=visit-room&action=create')).toBe('accepted');
    } finally {
      clock.mockRestore();
      await relay.close();
    }
  });

  it('sizes the claim limit so that nothing is evicted early by default', () => {
    // 200 rooms, each cleaned up at most once per 5 minute grace, for 24 hours.
    expect(claimCap(200)).toBe(200 * 289);
    expect(claimCap(10_000)).toBe(100_000);
  });

  it('expires claims after the time limit and drops them on insert', () => {
    let time = 0;
    const claims = createClaimRegistry({ ttlMs: 100, now: () => time });
    claims.idle('gone', 'bb');
    time = 99;
    expect(claims.get('gone')).toBe('bb');
    time = 100;
    claims.idle('next', 'cc');
    expect(claims.size).toBe(1);
    expect(claims.get('gone')).toBeNull();
  });

  it('evicts an expired claim before an unexpired older one', () => {
    let time = 0;
    const claims = createClaimRegistry({ ttlMs: 100, max: 2, now: () => time });
    claims.idle('keep', 'aa');
    claims.idle('short', 'bb', 10);
    time = 20;
    claims.idle('new', 'cc');
    expect(claims.get('keep')).toBe('aa');
    expect(claims.get('new')).toBe('cc');
  });

  it('drops the least recently active claim beyond the limit', () => {
    const claims = createClaimRegistry({ max: 2 });
    claims.idle('one', 'aa');
    claims.idle('two', 'bb');
    claims.idle('one', 'aa');
    claims.idle('three', 'cc');
    expect(claims.get('two')).toBeNull();
    expect(claims.get('one')).toBe('aa');
    expect(claims.get('three')).toBe('cc');
  });
});

describe('Host token stays out of URLs', () => {
  it('accepts the token as a subprotocol, never echoes it, ignores it in the query', async () => {
    const relay = await startRelay();
    try {
      const host = await connect(relay, 'room=proto-room&action=create');
      const token = host.welcome.hostToken;

      const again = await connect(relay, 'room=proto-room&action=join', token);
      expect(again.welcome.role).toBe('host');
      expect(again.ws.protocol).toBe('streamlivejam');

      const query = await connect(relay, `room=proto-room&action=join&token=${token}`);
      expect(query.welcome.role).toBe('guest');

      // Offering only a token must not make the relay select (and echo) it.
      const lone = new WebSocket(`${relay.ws}?room=proto-room`, [`token.${token}`]);
      const outcome = await new Promise((resolve) => {
        lone.on('upgrade', (res) => resolve(res.headers['sec-websocket-protocol'] ?? 'none'));
        lone.on('error', () => {});
      });
      expect(outcome).toBe('none');
    } finally {
      await relay.close();
    }
  });

  it('serves clips by their own key, which only hosts receive', async () => {
    const relay = await startRelay();
    try {
      const host = await connect(relay, 'room=key-room&action=create');
      const token = host.welcome.hostToken;
      const upload = async (headers, query = '') => {
        const res = await fetch(`${relay.http}/api/clips?room=key-room${query}`, {
          method: 'POST',
          headers,
          body: makeTinyWavBuffer(),
        });
        expect(res.status).toBe(201);
        return (await res.json()).clip;
      };

      const added = nextMessage(host.ws, (m) => m.t === 'clip_added');
      const guestReply = await upload({});
      const first = (await added).clip;
      expect(guestReply.key).toBeUndefined();
      expect(first.key).toMatch(/^[a-f0-9]{36}$/);

      const second = await upload({ 'X-Host-Token': token });
      expect(second.fromRole).toBe('host');
      expect(second.key).toMatch(/^[a-f0-9]{36}$/);
      expect(second.key).not.toBe(first.key);
      expect((await upload({}, `&token=${token}`)).fromRole).toBe('guest');

      const get = async (query) =>
        (await fetch(`${relay.http}/api/clips/${first.id}?room=key-room${query}`)).status;
      expect(await get(`&key=${first.key}`)).toBe(200);
      expect(await get(`&key=${second.key}`)).toBe(403);
      expect(await get(`&token=${token}`)).toBe(403);
      expect(await get('')).toBe(403);

      const rejoined = await connect(relay, 'room=key-room&action=join', token);
      expect(rejoined.welcome.clips[0].key).toBe(first.key);
    } finally {
      await relay.close();
    }
  });
});

describe('Total stored-clip limit', () => {
  const size = makeTinyWavBuffer().length;
  const upload = async (relay, room) =>
    fetch(`${relay.http}/api/clips?room=${room}`, { method: 'POST', body: makeTinyWavBuffer() });
  const stored = async (relay) => (await (await fetch(`${relay.http}/health`)).json()).clipBytes;

  it('refuses clips beyond the limit until some are deleted', async () => {
    const relay = await startRelay({ maxTotalClipBytes: 2 * size });
    try {
      const a = await connect(relay, 'room=total-a&action=create');
      const b = await connect(relay, 'room=total-b&action=create');
      expect((await upload(relay, 'total-a')).status).toBe(201);
      expect((await upload(relay, 'total-b')).status).toBe(201);
      const full = await upload(relay, 'total-b');
      expect(full.status).toBe(507);
      expect((await full.json()).error).toMatch(/full/);
      expect(await stored(relay)).toBe(2 * size);

      const cleared = nextMessage(a.ws, (m) => m.t === 'clips_cleared');
      a.ws.send(JSON.stringify({ t: 'clear_clips' }));
      await cleared;
      expect((await upload(relay, 'total-b')).status).toBe(201);
    } finally {
      await relay.close();
    }
  });

  it('lets a full room replace its own oldest clip at the limit', async () => {
    const relay = await startRelay({ maxClips: 1, maxTotalClipBytes: size });
    try {
      await connect(relay, 'room=total-full&action=create');
      expect((await upload(relay, 'total-full')).status).toBe(201);
      expect((await upload(relay, 'total-full')).status).toBe(201);
      expect(await stored(relay)).toBe(size);
    } finally {
      await relay.close();
    }
  });

  it('defaults to 200 MB and is configurable', () => {
    expect(readConfig({}).maxTotalClipBytes).toBe(200 * 1024 * 1024);
    expect(readConfig({ MAX_TOTAL_CLIP_MB: '64' }).maxTotalClipBytes).toBe(64 * 1024 * 1024);
  });
});
