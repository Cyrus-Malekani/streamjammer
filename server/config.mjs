/** Single source of settings and defaults, used by the relay and the Vite build. */
export function readConfig(env = process.env) {
  const text = (key, fallback) => (env[key] ?? '').replace(/[<>]/g, '').trim() || fallback;
  const int = (key, fallback, min, max) => {
    const n = Number.parseInt(env[key] ?? '', 10);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  const maxClipSeconds = int('MAX_CLIP_SECONDS', 15, 1, 60);

  return {
    appName: text('APP_NAME', 'streamlivejam').replace(/["'`&\\$]/g, ''),
    roomPrefix: text('ROOM_PREFIX', 'jam').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jam',
    pausedMessage: text('PAUSED_MESSAGE', 'Paused — Eyes on the live stream!'),
    basePath: (env.BASE_PATH ?? '').replace(/\/+$/, ''),
    host: env.HOST || '127.0.0.1',
    port: int('PORT', 8787, 1, 65535),
    maxRooms: int('MAX_ROOMS', 200, 1, 10000),
    maxPeers: int('MAX_PEERS', 64, 2, 1000),
    maxClips: int('MAX_CLIPS', 20, 1, 200),
    maxClipSeconds,
    // All rooms together; clips are held in memory.
    maxTotalClipBytes: int('MAX_TOTAL_CLIP_MB', 200, 10, 4096) * 1024 * 1024,
    // 16-bit 44.1 kHz mono is 88200 bytes/s; keep 20 % headroom.
    maxClipBytes: Math.max(2.5 * 1024 * 1024, Math.round(maxClipSeconds * 88200 * 1.2)),
  };
}
