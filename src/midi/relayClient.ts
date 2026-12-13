import { ROOM_PREFIX } from '../config';
export interface HostSliderState {
  id: string;
  name: string;
  channel: number;
  cc: number;
  value: number;
}

export interface GuestSliderState {
  id: string;
  name: string;
  value: number;
}

export interface VoiceClipMeta {
  id: string;
  filename: string;
  label: string;
  durationMs: number;
  sizeBytes: number;
  peaks: number[];
  fromRole: 'host' | 'guest';
  createdAt: number;
  /** Downloads this clip. The relay sends it to hosts only. */
  key: string;
}

export type ClientRole = 'host' | 'guest' | null;
export type RelayConnectionState = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface RelaySnapshot {
  state: RelayConnectionState;
  room: string;
  role: ClientRole;
  hostToken: string | null;
  enabled: boolean;
  micEnabled: boolean;
  disabledMessage: string;
  hostOnline: boolean;
  peers: number;
  guests: number;
  abletonBridges: number;
  latencyMs: number | null;
  errorMessage?: string;
}

export interface RemoteCcPayload {
  from: string;
  sliderId: string;
  channel?: number;
  cc?: number;
  value: number;
  force: boolean;
}

export interface RelayCallbacks {
  onStatus: (snapshot: RelaySnapshot) => void;
  onSlidersSync: (sliders: Array<HostSliderState | GuestSliderState>, role: 'host' | 'guest') => void;
  onRemoteCc: (payload: RemoteCcPayload) => void;
  onClipsInit: (clips: VoiceClipMeta[]) => void;
  onClipAdded: (clip: VoiceClipMeta) => void;
  onClipDeleted: (clipId: string) => void;
  onClipsCleared: () => void;
}

export function sanitizeRoomCode(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 48);
}

export function generateRoomCode(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let suffix = '';
  for (const b of bytes) {
    suffix += alphabet[b % alphabet.length];
  }
  return `${ROOM_PREFIX}-${suffix}`;
}

export function resolveAppBasePath(): string {
  let dir = window.location.pathname;
  if (!dir.endsWith('/')) {
    const lastSlash = dir.lastIndexOf('/');
    dir = lastSlash >= 0 ? dir.slice(0, lastSlash + 1) : '/';
  }
  return dir;
}

export function resolveRelayWsUrl(room: string, action: 'create' | 'join'): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams({ room, action });
  return `${proto}//${window.location.host}${resolveAppBasePath()}ws?${params.toString()}`;
}

/** The host token goes in a subprotocol, not in the URL. */
export function resolveRelayProtocols(token?: string | null): string[] {
  const protocols = ['streamlivejam'];
  // Anything but hex is not a relay token and could make `new WebSocket` throw.
  if (token && /^[a-f0-9]{1,64}$/i.test(token)) protocols.push(`token.${token}`);
  return protocols;
}

export function resolveClipUploadUrl(room: string): string {
  const params = new URLSearchParams({ room });
  return `${window.location.origin}${resolveAppBasePath()}api/clips?${params.toString()}`;
}

export function resolveClipFileUrl(
  clipId: string,
  room: string,
  key: string,
  download = false,
): string {
  const params = new URLSearchParams({ room, key });
  if (download) params.set('download', '1');
  return `${window.location.origin}${resolveAppBasePath()}api/clips/${clipId}?${params.toString()}`;
}

export class RelayClient {
  private ws: WebSocket | null = null;
  private callbacks: RelayCallbacks;
  private snapshot: RelaySnapshot = {
    state: 'disconnected',
    room: '',
    role: null,
    hostToken: null,
    enabled: true,
    micEnabled: true,
    disabledMessage: 'Paused — Eyes on the live stream!',
    hostOnline: false,
    peers: 0,
    guests: 0,
    abletonBridges: 0,
    latencyMs: null,
  };
  private connectAction: 'create' | 'join' = 'join';
  private connectToken: string | null = null;
  private abletonReady = false;
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private shouldReconnect = false;

  constructor(callbacks: RelayCallbacks) {
    this.callbacks = callbacks;
  }

  getSnapshot(): RelaySnapshot {
    return { ...this.snapshot };
  }

  connect(rawRoom: string, action: 'create' | 'join', savedToken?: string | null): boolean {
    const room = sanitizeRoomCode(rawRoom);
    if (!room) {
      this.snapshot = {
        ...this.snapshot,
        state: 'error',
        errorMessage: 'Enter a valid room code (letters, numbers, - or _).',
      };
      this.emit();
      return false;
    }

    this.disconnect(false);
    this.shouldReconnect = true;
    this.connectAction = action;
    this.connectToken = savedToken ?? null;

    this.snapshot = {
      ...this.snapshot,
      state: 'connecting',
      room,
      role: null,
      hostToken: this.connectToken,
      peers: 0,
      guests: 0,
      abletonBridges: 0,
      latencyMs: null,
      errorMessage: undefined,
    };
    this.emit();

    const url = resolveRelayWsUrl(room, action);
    const ws = new WebSocket(url, resolveRelayProtocols(this.connectToken));
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.startPinging();
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.t === 'error') {
        this.shouldReconnect = false;
        this.snapshot = {
          ...this.snapshot,
          state: 'error',
          errorMessage: String(msg.message || 'Connection rejected.'),
        };
        this.emit();
        return;
      }

      if (msg.t === 'welcome') {
        const role: 'host' | 'guest' = msg.role === 'host' ? 'host' : 'guest';
        const hostToken =
          role === 'host' && typeof msg.hostToken === 'string' ? msg.hostToken : null;
        if (hostToken) {
          this.connectToken = hostToken;
          this.connectAction = 'create';
        }

        this.snapshot = {
          state: 'connected',
          room: String(msg.room || room),
          role,
          hostToken,
          enabled: Boolean(msg.enabled),
          micEnabled: Boolean(msg.micEnabled),
          disabledMessage: String(msg.disabledMessage || 'Paused — Eyes on the live stream!'),
          hostOnline: Boolean(msg.hostOnline),
          peers: Number(msg.peers) || 1,
          guests: Number(msg.guests) || 0,
          abletonBridges: Number(msg.abletonBridges) || 0,
          latencyMs: this.snapshot.latencyMs,
          errorMessage: undefined,
        };
        this.emit();

        if (role === 'host') {
          this.sendJson({ t: 'hello', abletonReady: this.abletonReady });
        }

        if (Array.isArray(msg.sliders)) {
          this.callbacks.onSlidersSync(msg.sliders as Array<HostSliderState | GuestSliderState>, role);
        }
        if (role === 'host' && Array.isArray(msg.clips)) {
          this.callbacks.onClipsInit(msg.clips as VoiceClipMeta[]);
        }
        return;
      }

      if (msg.t === 'presence') {
        this.snapshot = {
          ...this.snapshot,
          peers: Number(msg.peers) || 1,
          guests: Number(msg.guests) || 0,
          abletonBridges: Number(msg.abletonBridges) || 0,
          hostOnline: Boolean(msg.hostOnline),
        };
        this.emit();
        return;
      }

      if (msg.t === 'enabled') {
        this.snapshot = {
          ...this.snapshot,
          enabled: Boolean(msg.enabled),
          disabledMessage: String(msg.disabledMessage || 'Paused — Eyes on the live stream!'),
        };
        this.emit();
        return;
      }

      if (msg.t === 'mic_enabled') {
        this.snapshot = {
          ...this.snapshot,
          micEnabled: Boolean(msg.micEnabled),
        };
        this.emit();
        return;
      }

      if (msg.t === 'config' && Array.isArray(msg.sliders) && this.snapshot.role) {
        this.callbacks.onSlidersSync(
          msg.sliders as Array<HostSliderState | GuestSliderState>,
          this.snapshot.role,
        );
        return;
      }

      if (msg.t === 'clip_added' && msg.clip && typeof msg.clip === 'object') {
        this.callbacks.onClipAdded(msg.clip as VoiceClipMeta);
        return;
      }

      if (msg.t === 'clip_deleted' && typeof msg.clipId === 'string') {
        this.callbacks.onClipDeleted(msg.clipId);
        return;
      }

      if (msg.t === 'clips_cleared') {
        this.callbacks.onClipsCleared();
        return;
      }

      if (msg.t === 'pong' && typeof msg.ts === 'number') {
        const rtt = Math.max(1, Math.round(performance.now() - msg.ts));
        this.snapshot = { ...this.snapshot, latencyMs: rtt };
        this.emit();
        return;
      }

      if (msg.t === 'cc') {
        this.callbacks.onRemoteCc({
          from: String(msg.from || ''),
          sliderId: String(msg.sliderId || ''),
          channel: typeof msg.channel === 'number' ? msg.channel : undefined,
          cc: typeof msg.cc === 'number' ? msg.cc : undefined,
          value: Number(msg.value) || 0,
          force: Boolean(msg.force),
        });
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.stopPinging();
      this.ws = null;

      if (this.shouldReconnect) {
        this.snapshot = {
          ...this.snapshot,
          state: 'connecting',
          latencyMs: null,
          errorMessage: 'Connection lost — reconnecting…',
        };
        this.emit();
        this.reconnectTimer = window.setTimeout(() => {
          if (this.shouldReconnect && this.snapshot.room) {
            this.connect(this.snapshot.room, this.connectAction, this.connectToken);
          }
        }, 2000);
      } else if (this.snapshot.state !== 'error') {
        this.snapshot = {
          ...this.snapshot,
          state: 'disconnected',
          role: null,
          peers: 0,
          guests: 0,
          abletonBridges: 0,
          latencyMs: null,
        };
        this.emit();
      }
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.snapshot = {
        ...this.snapshot,
        errorMessage: 'Could not reach live relay server.',
      };
      this.emit();
    });

    return true;
  }

  disconnect(clearRoom = false): void {
    this.shouldReconnect = false;
    this.stopPinging();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      old.close();
    }
    this.snapshot = {
      ...this.snapshot,
      state: 'disconnected',
      room: clearRoom ? '' : this.snapshot.room,
      role: null,
      peers: 0,
      guests: 0,
      abletonBridges: 0,
      latencyMs: null,
      errorMessage: undefined,
    };
    this.emit();
  }

  setAbletonStatus(abletonReady: boolean): void {
    if (this.abletonReady === abletonReady) return;
    this.abletonReady = abletonReady;
    if (this.snapshot.role === 'host') {
      this.sendJson({ t: 'hello', abletonReady });
    }
  }

  sendCc(sliderId: string, value: number, force = false): void {
    this.sendJson({ t: 'cc', sliderId, value, force });
  }

  sendConfig(sliders: HostSliderState[]): void {
    if (this.snapshot.role !== 'host') return;
    this.sendJson({ t: 'config', sliders });
  }

  sendSetEnabled(enabled: boolean, disabledMessage: string): void {
    if (this.snapshot.role !== 'host') return;
    this.sendJson({ t: 'set_enabled', enabled, disabledMessage });
  }

  sendSetMicEnabled(micEnabled: boolean): void {
    if (this.snapshot.role !== 'host') return;
    this.sendJson({ t: 'set_mic_enabled', micEnabled });
  }

  sendDeleteClip(clipId: string): void {
    if (this.snapshot.role !== 'host') return;
    this.sendJson({ t: 'delete_clip', clipId });
  }

  sendClearClips(): void {
    if (this.snapshot.role !== 'host') return;
    this.sendJson({ t: 'clear_clips' });
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private startPinging(): void {
    this.stopPinging();
    const doPing = () => this.sendJson({ t: 'ping', ts: performance.now() });
    doPing();
    this.pingTimer = window.setInterval(doPing, 5000);
  }

  private stopPinging(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private emit(): void {
    this.callbacks.onStatus(this.getSnapshot());
  }
}
