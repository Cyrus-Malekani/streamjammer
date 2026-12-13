import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { readConfig } from './config.mjs';

const MAX_SLIDERS = 16;
const EMPTY_ROOM_GRACE_MS = 5 * 60 * 1000;
const CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CLAIMS = 100_000;
const WS_PROTOCOL = 'streamlivejam';
const WS_TOKEN_PREFIX = 'token.';

/**
 * @typedef {{ id: string, name: string, channel: number, cc: number, value: number }} SyncedSlider
 * @typedef {{
 *   id: string,
 *   filename: string,
 *   label: string,
 *   durationMs: number,
 *   sizeBytes: number,
 *   peaks: number[],
 *   fromRole: 'host' | 'guest',
 *   createdAt: number,
 *   downloadKey: string,
 *   wavBuffer: Buffer
 * }} StoredClip
 * @typedef {{
 *   hostToken: string | null,
 *   ownerToken?: string,
 *   ownerExpiresAt?: number,
 *   enabled: boolean,
 *   micEnabled: boolean,
 *   disabledMessage: string,
 *   sliders: SyncedSlider[],
 *   clips: StoredClip[],
 *   nextClipNum: number,
 *   clients: Map<string, ClientEntry>,
 *   cleanupTimer: ReturnType<typeof setTimeout> | null
 * }} Room
 * @typedef {{
 *   id: string,
 *   ws: WebSocket,
 *   room: string,
 *   role: 'host' | 'guest',
 *   abletonReady: boolean,
 *   alive: boolean
 * }} ClientEntry
 */

/**
 * Enough for every claim that can be made within the TTL: a new one needs a
 * hosted room to be cleaned up, which happens at most once per grace period and
 * room. The ceiling bounds memory when maxRooms is configured very high.
 */
export function claimCap(maxRooms) {
  const cleanupsPerRoom = Math.ceil(CLAIM_TTL_MS / EMPTY_ROOM_GRACE_MS) + 1;
  return Math.min(maxRooms * cleanupsPerRoom, MAX_CLAIMS);
}

/**
 * Remembers which token owns the code of a room that no longer exists; while a
 * room exists, the token is kept on the room itself. In memory only, so a
 * restart forgets all claims.
 */
export function createClaimRegistry({
  ttlMs = CLAIM_TTL_MS,
  max = MAX_CLAIMS,
  now = () => Date.now(),
} = {}) {
  /** @type {Map<string, { token: string, expiresAt: number }>} */
  const claims = new Map();
  const isExpired = (claim) => now() >= claim.expiresAt;

  const find = (roomId) => {
    const claim = claims.get(roomId);
    if (!claim) return null;
    if (isExpired(claim)) {
      claims.delete(roomId);
      return null;
    }
    return claim;
  };

  const prune = () => {
    for (const [roomId, claim] of claims) {
      if (!isExpired(claim)) break;
      claims.delete(roomId);
    }
    if (claims.size <= max) return;
    // Visited rooms keep their old expiry, so expired claims can also sit further back.
    for (const [roomId, claim] of claims) {
      if (isExpired(claim)) claims.delete(roomId);
    }
    while (claims.size > max) claims.delete(claims.keys().next().value);
  };

  return {
    get size() {
      return claims.size;
    },
    get: (roomId) => find(roomId)?.token ?? null,
    /** Remove and return the claim, for a room that exists again. */
    take(roomId) {
      const claim = find(roomId);
      claims.delete(roomId);
      return claim;
    },
    idle(roomId, token, expiresAt = now() + ttlMs) {
      claims.delete(roomId);
      claims.set(roomId, { token, expiresAt });
      prune();
    },
  };
}

const ROOM_TAKEN_ERROR = {
  t: 'error',
  code: 'ROOM_TAKEN',
  message: 'That room already has a host. Pick a new room code or join as a guest.',
};

export function sanitizeRoomId(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 48);
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeToken(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/[^a-fA-F0-9]/g, '').slice(0, 64);
}

function tokensEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** The host token travels as a second subprotocol, so it never appears in a URL. */
function tokenFromProtocols(header) {
  const offered = String(header || '').split(',').map((p) => p.trim());
  const match = offered.find((p) => p.startsWith(WS_TOKEN_PREFIX));
  return sanitizeToken(match?.slice(WS_TOKEN_PREFIX.length));
}

function sanitizeSliders(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  return raw.slice(0, MAX_SLIDERS).map((s, idx) => ({
    id:
      typeof s?.id === 'string' && s.id.trim()
        ? s.id.trim().slice(0, 48)
        : `slider-${idx + 1}`,
    name:
      typeof s?.name === 'string' && s.name.trim()
        ? s.name.trim().slice(0, 32)
        : `Slider ${idx + 1}`,
    channel: clampInt(s?.channel, 1, 16, 1),
    cc: clampInt(s?.cc, 0, 127, 20),
    value: clampInt(s?.value, 0, 127, 64),
  }));
}

function sanitizeClipLabel(raw) {
  if (typeof raw !== 'string') return '';
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // Keep raw if not URI-encoded
  }
  return raw.trim().replace(/[\r\n\t]+/g, ' ').slice(0, 36);
}

function makeSafeFilename(num, label) {
  const prefix = String(num).padStart(2, '0');
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return `${prefix}-${slug || 'voice-clip'}.wav`;
}

function parsePeaksHeader(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw
    .split(',')
    .slice(0, 64)
    .map((p) => clampInt(p, 0, 100, 10));
}

function isValidWavBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return false;
  return buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE';
}

function toClipMeta(clip) {
  return {
    id: clip.id,
    filename: clip.filename,
    label: clip.label,
    durationMs: clip.durationMs,
    sizeBytes: clip.sizeBytes,
    peaks: clip.peaks,
    fromRole: clip.fromRole,
    createdAt: clip.createdAt,
  };
}

/** Hosts also get the key that downloads the clip. */
function toHostClipMeta(clip) {
  return { ...toClipMeta(clip), key: clip.downloadKey };
}

function toPublicSliders(sliders) {
  return sliders.map(({ id, name, value }) => ({ id, name, value }));
}

function defaultSliders() {
  return [{ id: 'slider-1', name: 'Slider 1', channel: 1, cc: 20, value: 64 }];
}

function safeSend(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function getRoomCounts(room) {
  let hosts = 0;
  let guests = 0;
  let abletonBridges = 0;
  for (const c of room.clients.values()) {
    if (c.role === 'host') hosts++;
    else guests++;
    if (c.abletonReady) abletonBridges++;
  }
  return { hosts, guests, peers: room.clients.size, abletonBridges };
}

function broadcastPresence(room) {
  const counts = getRoomCounts(room);
  const msg = {
    t: 'presence',
    ...counts,
    hostOnline: counts.hosts > 0,
  };
  for (const c of room.clients.values()) {
    safeSend(c.ws, msg);
  }
}

function broadcastConfig(room, senderId) {
  const hostPayload = JSON.stringify({
    t: 'config',
    from: senderId,
    sliders: room.sliders,
  });
  const guestPayload = JSON.stringify({
    t: 'config',
    from: senderId,
    sliders: toPublicSliders(room.sliders),
  });

  for (const c of room.clients.values()) {
    if (c.id === senderId || c.ws.readyState !== WebSocket.OPEN) continue;
    c.ws.send(c.role === 'host' ? hostPayload : guestPayload);
  }
}

function broadcastEnabled(room) {
  const msg = JSON.stringify({
    t: 'enabled',
    enabled: room.enabled,
    disabledMessage: room.disabledMessage,
  });
  for (const c of room.clients.values()) {
    if (c.ws.readyState === WebSocket.OPEN) {
      c.ws.send(msg);
    }
  }
}

function broadcastMicEnabled(room) {
  const msg = JSON.stringify({
    t: 'mic_enabled',
    micEnabled: room.micEnabled,
  });
  for (const c of room.clients.values()) {
    if (c.ws.readyState === WebSocket.OPEN) {
      c.ws.send(msg);
    }
  }
}

function broadcastToHosts(room, payload) {
  const serialized = JSON.stringify(payload);
  for (const c of room.clients.values()) {
    if (c.role === 'host' && c.ws.readyState === WebSocket.OPEN) {
      c.ws.send(serialized);
    }
  }
}

function broadcastCc(room, senderId, slider, value, force) {
  const hostMsg = JSON.stringify({
    t: 'cc',
    from: senderId,
    sliderId: slider.id,
    channel: slider.channel,
    cc: slider.cc,
    value,
    force,
  });
  const guestMsg = JSON.stringify({
    t: 'cc',
    from: senderId,
    sliderId: slider.id,
    value,
  });

  for (const c of room.clients.values()) {
    if (c.id === senderId || c.ws.readyState !== WebSocket.OPEN) continue;
    c.ws.send(c.role === 'host' ? hostMsg : guestMsg);
  }
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Parse the request path and query. The base is fixed: the Host header is
 * client-controlled and only the path and query are ever used.
 */
function parseRequestUrl(req) {
  try {
    return new URL(req.url || '/', 'http://relay.invalid');
  } catch {
    return null;
  }
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

export function createRelayServer(config = readConfig()) {
  const {
    basePath,
    maxRooms: MAX_ROOMS,
    maxPeers: MAX_PEERS_PER_ROOM,
    maxClips: MAX_CLIPS_PER_ROOM,
    maxClipBytes: MAX_CLIP_BYTES,
    maxTotalClipBytes: MAX_TOTAL_CLIP_BYTES,
    pausedMessage: DEFAULT_DISABLED_MESSAGE,
    emptyRoomGraceMs = EMPTY_ROOM_GRACE_MS, // overridden by tests only
  } = config;

  /** @type {Map<string, Room>} */
  const rooms = new Map();
  const claims = createClaimRegistry({ max: claimCap(MAX_ROOMS) });

  /** Bytes of audio held in all rooms together. */
  function storedClipBytes() {
    let total = 0;
    for (const room of rooms.values()) {
      for (const clip of room.clips) total += clip.sizeBytes;
    }
    return total;
  }

  /** Remove a room, moving its owner's claim to the registry. */
  function deleteRoom(roomId, room) {
    rooms.delete(roomId);
    if (room.hostToken) {
      claims.idle(roomId, room.hostToken);
    } else if (room.ownerToken) {
      // Only hosting renews a claim; a guest visit leaves its expiry alone.
      claims.idle(roomId, room.ownerToken, room.ownerExpiresAt);
    }
  }

  const httpServer = http.createServer(async (req, res) => {
    const url = parseRequestUrl(req);
    if (!url) {
      sendJson(res, 400, { error: 'Bad request.' });
      return;
    }
    // Strip BASE_PATH so /api/... (dev) and <base>/api/... (nginx) work identically
    const normalizedPath =
      basePath && url.pathname.startsWith(`${basePath}/`)
        ? url.pathname.slice(basePath.length)
        : url.pathname;

    if (normalizedPath === '/health') {
      let clientCount = 0;
      let clipCount = 0;
      for (const r of rooms.values()) {
        clientCount += r.clients.size;
        clipCount += r.clips.length;
      }
      sendJson(res, 200, {
        ok: true,
        rooms: rooms.size,
        clients: clientCount,
        clips: clipCount,
        clipBytes: storedClipBytes(),
      });
      return;
    }

    // POST /api/clips?room=<code> [X-Host-Token: <hostToken>] -> Upload 16-bit WAV voice clip
    if (req.method === 'POST' && normalizedPath === '/api/clips') {
      const roomId = sanitizeRoomId(url.searchParams.get('room') || '');
      const token = sanitizeToken(req.headers['x-host-token']);
      const room = roomId ? rooms.get(roomId) : null;

      if (!room || !room.hostToken) {
        sendJson(res, 404, { error: 'Room not active.' });
        return;
      }

      const isHost = Boolean(token && tokensEqual(token, room.hostToken));
      const guestBlocked = () => !isHost && (!room.enabled || !room.micEnabled);
      const pausedError = { error: 'Voice clip recording is currently paused by the host.' };
      if (guestBlocked()) {
        sendJson(res, 403, pausedError);
        return;
      }

      let wavBuffer;
      try {
        wavBuffer = await readRequestBody(req, MAX_CLIP_BYTES);
      } catch (err) {
        const status = err && typeof err === 'object' && 'statusCode' in err ? err.statusCode : 400;
        sendJson(res, Number(status) || 400, {
          error: status === 413 ? 'Clip exceeds maximum allowed size.' : 'Upload failed.',
        });
        return;
      }

      // The body can take a while: the room or the permission may have changed.
      if (rooms.get(roomId) !== room) {
        sendJson(res, 404, { error: 'Room not active.' });
        return;
      }
      if (guestBlocked()) {
        sendJson(res, 403, pausedError);
        return;
      }

      if (!isValidWavBuffer(wavBuffer)) {
        sendJson(res, 400, { error: 'Invalid WAV file format.' });
        return;
      }

      // A full room drops its oldest clips to make space, so those don't count.
      // Other rooms' clips are never dropped: a stranger could wipe them.
      const evictCount = Math.max(0, room.clips.length + 1 - MAX_CLIPS_PER_ROOM);
      const freed = room.clips.slice(0, evictCount).reduce((sum, c) => sum + c.sizeBytes, 0);
      if (storedClipBytes() - freed + wavBuffer.length > MAX_TOTAL_CLIP_BYTES) {
        sendJson(res, 507, { error: 'Clip storage is full. Delete some clips and try again.' });
        return;
      }

      const label = sanitizeClipLabel(String(req.headers['x-clip-label'] || ''));
      const durationMs = clampInt(req.headers['x-clip-duration'], 100, 20_000, 1000);
      const peaks = parsePeaksHeader(String(req.headers['x-clip-peaks'] || ''));

      const clipNum = room.nextClipNum++;
      const filename = makeSafeFilename(clipNum, label);
      /** @type {StoredClip} */
      const clip = {
        id: crypto.randomBytes(6).toString('hex'),
        filename,
        label: label || `Voice Clip #${clipNum}`,
        durationMs,
        sizeBytes: wavBuffer.length,
        peaks,
        fromRole: isHost ? 'host' : 'guest',
        createdAt: Date.now(),
        downloadKey: crypto.randomBytes(18).toString('hex'),
        wavBuffer,
      };

      room.clips.push(clip);
      while (room.clips.length > MAX_CLIPS_PER_ROOM) {
        const evicted = room.clips.shift();
        if (evicted) {
          broadcastToHosts(room, { t: 'clip_deleted', clipId: evicted.id });
        }
      }

      broadcastToHosts(room, { t: 'clip_added', clip: toHostClipMeta(clip) });
      sendJson(res, 201, { ok: true, clip: isHost ? toHostClipMeta(clip) : toClipMeta(clip) });
      return;
    }

    // GET /api/clips/:clipId?room=<code>&key=<clipKey>[&download=1] -> Download/Play WAV (Host only)
    const clipMatch = normalizedPath.match(/^\/api\/clips\/([a-f0-9]{12})$/);
    if (req.method === 'GET' && clipMatch) {
      const clipId = clipMatch[1];
      const roomId = sanitizeRoomId(url.searchParams.get('room') || '');
      const key = sanitizeToken(url.searchParams.get('key') || '');
      const clip = rooms.get(roomId)?.clips.find((c) => c.id === clipId);

      if (key && !clip) {
        sendJson(res, 404, { error: 'Clip not found.' });
        return;
      }
      if (!key || !tokensEqual(key, clip.downloadKey)) {
        sendJson(res, 403, { error: 'Host authorization required.' });
        return;
      }

      const forceDownload = url.searchParams.get('download') === '1';
      res.writeHead(200, {
        'Content-Type': 'audio/wav',
        'Content-Length': String(clip.wavBuffer.length),
        'Content-Disposition': `${forceDownload ? 'attachment' : 'inline'}; filename="${clip.filename}"`,
        'Cache-Control': 'no-store',
      });
      res.end(clip.wavBuffer);
      return;
    }

    res.writeHead(426, { 'Content-Type': 'text/plain' });
    res.end('WebSocket connection required');
  });

  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: 16 * 1024,
    // Select only the app protocol, so the token one is never echoed back.
    handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });

  wss.on('connection', (ws, req) => {
    // Attach first: a connection rejected below can still emit errors.
    ws.on('error', () => {
      // Handled by close
    });

    const url = parseRequestUrl(req);
    if (!url) {
      ws.close(1008, 'Bad request');
      return;
    }
    const roomId = sanitizeRoomId(url.searchParams.get('room') || '');
    const action = url.searchParams.get('action') || 'join';
    const providedToken = tokenFromProtocols(req.headers['sec-websocket-protocol']);

    if (!roomId) {
      ws.close(1008, 'Missing or invalid room code');
      return;
    }

    let room = rooms.get(roomId);
    // The token that owns this room code, even if the room was cleaned up since.
    const ownerToken = room ? room.hostToken || room.ownerToken : claims.get(roomId);
    const holdsToken = Boolean(
      ownerToken && providedToken && tokensEqual(providedToken, ownerToken),
    );
    /** @type {'host' | 'guest'} */
    let role = 'guest';
    let issuedToken = undefined;

    // Turn connections away before touching any room or its cleanup timer.
    if (ownerToken && !holdsToken && action === 'create') {
      safeSend(ws, ROOM_TAKEN_ERROR);
      ws.close(1008, 'Room already hosted');
      return;
    }

    if (!room) {
      if (rooms.size >= MAX_ROOMS) {
        ws.close(1013, 'Server room limit reached');
        return;
      }

      const claim = claims.take(roomId);
      if (action === 'create') {
        const hostToken = providedToken || crypto.randomBytes(18).toString('hex');
        room = {
          hostToken,
          enabled: true,
          micEnabled: true,
          disabledMessage: DEFAULT_DISABLED_MESSAGE,
          sliders: defaultSliders(),
          clips: [],
          nextClipNum: 1,
          clients: new Map(),
          cleanupTimer: null,
        };
        rooms.set(roomId, room);
        role = 'host';
        issuedToken = hostToken;
      } else {
        room = {
          hostToken: null,
          enabled: false,
          micEnabled: false,
          ownerToken: claim?.token,
          ownerExpiresAt: claim?.expiresAt,
          disabledMessage: 'Waiting for host to start the session…',
          sliders: [],
          clips: [],
          nextClipNum: 1,
          clients: new Map(),
          cleanupTimer: null,
        };
        rooms.set(roomId, room);
        role = 'guest';
      }
    } else {
      if (room.clients.size >= MAX_PEERS_PER_ROOM) {
        ws.close(1013, 'Room is full');
        return;
      }
      if (room.cleanupTimer) {
        clearTimeout(room.cleanupTimer);
        room.cleanupTimer = null;
      }

      if (room.hostToken && holdsToken) {
        role = 'host';
        issuedToken = room.hostToken;
      } else if (!room.hostToken && action === 'create') {
        const hostToken = providedToken || crypto.randomBytes(18).toString('hex');
        room.hostToken = hostToken;
        room.enabled = true;
        room.micEnabled = true;
        room.disabledMessage = DEFAULT_DISABLED_MESSAGE;
        if (room.sliders.length === 0) {
          room.sliders = defaultSliders();
        }
        role = 'host';
        issuedToken = hostToken;
        broadcastEnabled(room);
        broadcastMicEnabled(room);
        broadcastConfig(room, '');
      } else {
        role = 'guest';
      }
    }

    const clientId = crypto.randomBytes(6).toString('hex');
    /** @type {ClientEntry} */
    const entry = {
      id: clientId,
      ws,
      room: roomId,
      role,
      abletonReady: false,
      alive: true,
    };
    room.clients.set(clientId, entry);

    ws.on('pong', () => {
      entry.alive = true;
    });

    const counts = getRoomCounts(room);
    safeSend(ws, {
      t: 'welcome',
      clientId,
      room: roomId,
      role,
      ...(role === 'host' ? { hostToken: issuedToken } : {}),
      enabled: room.enabled,
      micEnabled: room.micEnabled,
      disabledMessage: room.disabledMessage,
      ...counts,
      hostOnline: counts.hosts > 0,
      sliders: role === 'host' ? room.sliders : toPublicSliders(room.sliders),
      ...(role === 'host' ? { clips: room.clips.map(toHostClipMeta) } : {}),
    });
    broadcastPresence(room);

    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.t === 'ping') {
        safeSend(ws, { t: 'pong', ts: typeof msg.ts === 'number' ? msg.ts : Date.now() });
        return;
      }

      if (msg.t === 'hello') {
        if (entry.role !== 'host') return;
        const nextReady = Boolean(msg.abletonReady);
        if (entry.abletonReady !== nextReady) {
          entry.abletonReady = nextReady;
          broadcastPresence(room);
        }
        return;
      }

      if (msg.t === 'config') {
        if (entry.role !== 'host') return;
        const nextSliders = sanitizeSliders(msg.sliders);
        if (!nextSliders) return;
        room.sliders = nextSliders;
        broadcastConfig(room, clientId);
        return;
      }

      if (msg.t === 'set_enabled') {
        if (entry.role !== 'host') return;
        room.enabled = Boolean(msg.enabled);
        if (typeof msg.disabledMessage === 'string') {
          const trimmed = msg.disabledMessage.trim().slice(0, 120);
          room.disabledMessage = trimmed || DEFAULT_DISABLED_MESSAGE;
        }
        broadcastEnabled(room);
        return;
      }

      if (msg.t === 'set_mic_enabled') {
        if (entry.role !== 'host') return;
        room.micEnabled = Boolean(msg.micEnabled);
        broadcastMicEnabled(room);
        return;
      }

      if (msg.t === 'delete_clip') {
        if (entry.role !== 'host') return;
        const clipId = typeof msg.clipId === 'string' ? msg.clipId : '';
        const idx = room.clips.findIndex((c) => c.id === clipId);
        if (idx >= 0) {
          room.clips.splice(idx, 1);
          broadcastToHosts(room, { t: 'clip_deleted', clipId });
        }
        return;
      }

      if (msg.t === 'clear_clips') {
        if (entry.role !== 'host') return;
        room.clips = [];
        broadcastToHosts(room, { t: 'clips_cleared' });
        return;
      }

      if (msg.t === 'cc') {
        if (entry.role === 'guest' && !room.enabled) return;

        const sliderId = typeof msg.sliderId === 'string' ? msg.sliderId.slice(0, 48) : '';
        const slider = room.sliders.find((s) => s.id === sliderId);
        if (!slider) return;

        const value = clampInt(msg.value, 0, 127, slider.value);
        slider.value = value;
        const force = entry.role === 'host' && Boolean(msg.force);
        broadcastCc(room, clientId, slider, value, force);
      }
    });

    ws.on('close', () => {
      room.clients.delete(clientId);
      if (room.clients.size === 0) {
        if (room.hostToken) {
          room.cleanupTimer = setTimeout(() => {
            if (room.clients.size === 0) {
              deleteRoom(roomId, room);
            }
          }, emptyRoomGraceMs);
        } else {
          deleteRoom(roomId, room);
        }
      } else {
        broadcastPresence(room);
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const room of rooms.values()) {
      for (const c of room.clients.values()) {
        if (!c.alive) {
          c.ws.terminate();
          continue;
        }
        c.alive = false;
        c.ws.ping();
      }
    }
  }, 25_000);

  wss.on('close', () => {
    clearInterval(heartbeat);
    for (const room of rooms.values()) {
      if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
    }
  });

  return { httpServer, wss };
}
