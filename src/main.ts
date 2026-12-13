import './styles.css';
import { APP_NAME, MAX_CLIP_SECONDS, PAUSED_MESSAGE, ROOM_PREFIX } from './config';
import {
  ALL_CC_INFOS,
  SAFE_UNDEFINED_CCS,
  findDuplicateIds,
  getCcInfo,
  pickNextSafeCc,
} from './midi/ccCatalog';
import { WebMidiController, type WebMidiSnapshot } from './midi/webMidi';
import { readSavedSliders } from './savedSliders';
import {
  RelayClient,
  generateRoomCode,
  resolveClipFileUrl,
  resolveClipUploadUrl,
  sanitizeRoomCode,
  type GuestSliderState,
  type HostSliderState,
  type RelaySnapshot,
  type VoiceClipMeta,
} from './midi/relayClient';
import {
  MicWavRecorder,
  type RecordedWavClip,
} from './audio/wavRecorder';

interface SliderModel {
  id: string;
  name: string;
  channel: number;
  cc: number;
  value: number;
}

interface SliderDomRefs {
  track: HTMLElement;
  fill: HTMLElement;
  thumb: HTMLElement;
  valNum: HTMLElement;
}

// Minimal File System Access API types for Chrome/Edge/Brave Ableton Folder Sync
interface FsWritableStream {
  write(data: BufferSource | Blob | string): Promise<void>;
  close(): Promise<void>;
}
interface FsFileHandle {
  createWritable(): Promise<FsWritableStream>;
}
interface FsDirectoryHandle {
  name: string;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FsFileHandle>;
}
interface WindowWithDirPicker extends Window {
  showDirectoryPicker?: (options?: { mode?: 'read' | 'readwrite' }) => Promise<FsDirectoryHandle>;
}

const HOST_TOKENS_KEY = 'streamlivejam_host_tokens_v1';
const HOST_SLIDERS_KEY = 'streamlivejam_host_sliders_v1';

const midi = new WebMidiController();
let midiSnapshot: WebMidiSnapshot = midi.getSnapshot();
let midiInitialized = false;

let bridgeEnabled = true;
let showGuide = false;
let nextSliderNum = 2;
let txBlinkTimeout: number | null = null;
let renderedView: 'lobby' | 'host' | 'guest' | null = null;

let sliders: SliderModel[] = [
  { id: 'slider-1', name: 'Slider 1', channel: 1, cc: 20, value: 64 },
];

// Voice clips state
let voiceClips: VoiceClipMeta[] = [];
const savedToFolderIds = new Set<string>();
let abletonFolderHandle: FsDirectoryHandle | null = null;
let autoSaveToFolder = false;

// Audio playback state
let activeAudio: HTMLAudioElement | null = null;
let activePlayingKey: string | null = null;

// Mic recording draft state
let pendingDraft: RecordedWavClip | null = null;
let pendingDraftUrl: string | null = null;
let micStatusMessage = '';
let micStatusKind: 'info' | 'ok' | 'err' = 'info';
let micElapsedMs = 0;
let micUploading = false;

const sliderDomMap = new Map<string, SliderDomRefs>();

let relaySnapshot: RelaySnapshot = {
  state: 'disconnected',
  room: '',
  role: null,
  hostToken: null,
  enabled: true,
  micEnabled: true,
  disabledMessage: PAUSED_MESSAGE,
  hostOnline: false,
  peers: 0,
  guests: 0,
  abletonBridges: 0,
  latencyMs: null,
};

const micRecorder = new MicWavRecorder({
  onProgress: (elapsedMs, level) => {
    micElapsedMs = elapsedMs;
    const meterFill = document.getElementById('mic-meter-fill');
    if (meterFill) {
      meterFill.style.width = `${Math.round(level * 100)}%`;
    }
    const recBtn = document.getElementById('btn-mic-record');
    if (recBtn) {
      recBtn.textContent = `■ Stop (${(elapsedMs / 1000).toFixed(1)}s / ${MAX_CLIP_SECONDS}s)`;
    }
  },
  onFinished: (clip) => {
    clearPendingDraft();
    pendingDraft = clip;
    pendingDraftUrl = URL.createObjectURL(clip.blob);
    micStatusMessage = `Recorded ${(clip.durationMs / 1000).toFixed(1)}s WAV (${formatKb(clip.wavBytes.length)}) — preview or send!`;
    micStatusKind = 'info';
    renderMicRecorderArea();
  },
  onError: (msg) => {
    micStatusMessage = msg;
    micStatusKind = 'err';
    renderMicRecorderArea();
  },
});

function clearPendingDraft(): void {
  stopActiveAudio();
  if (pendingDraftUrl) {
    URL.revokeObjectURL(pendingDraftUrl);
    pendingDraftUrl = null;
  }
  pendingDraft = null;
}

function stopActiveAudio(): void {
  if (activeAudio) {
    activeAudio.pause();
    activeAudio.currentTime = 0;
    activeAudio = null;
  }
  activePlayingKey = null;
}

function togglePlayUrl(key: string, url: string, onStateChange: () => void): void {
  if (activePlayingKey === key) {
    stopActiveAudio();
    onStateChange();
    return;
  }
  stopActiveAudio();
  const audio = new Audio(url);
  activeAudio = audio;
  activePlayingKey = key;
  onStateChange();

  audio.addEventListener('ended', () => {
    if (activeAudio === audio) {
      activeAudio = null;
      activePlayingKey = null;
      onStateChange();
    }
  });
  audio.addEventListener('error', () => {
    if (activeAudio === audio) {
      activeAudio = null;
      activePlayingKey = null;
      onStateChange();
    }
  });
  void audio.play().catch(() => {
    stopActiveAudio();
    onStateChange();
  });
}

function formatKb(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function renderWaveformHtml(peaks: number[]): string {
  const bars = peaks.length > 0 ? peaks : Array(24).fill(18);
  return `<div class="clip-wave" aria-hidden="true">${bars
    .map((p) => `<span class="clip-wave-bar" style="height: ${Math.max(10, Math.min(100, p))}%"></span>`)
    .join('')}</div>`;
}

async function saveClipToAbletonFolder(clip: VoiceClipMeta): Promise<boolean> {
  if (!abletonFolderHandle || !relaySnapshot.room) {
    return false;
  }
  try {
    const fileUrl = resolveClipFileUrl(clip.id, relaySnapshot.room, clip.key);
    const res = await fetch(fileUrl);
    if (!res.ok) return false;
    const wavBlob = await res.blob();
    const fileHandle = await abletonFolderHandle.getFileHandle(clip.filename, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(wavBlob);
    await writable.close();
    savedToFolderIds.add(clip.id);
    renderHostClipsList();
    return true;
  } catch {
    return false;
  }
}

async function linkAbletonFolder(): Promise<void> {
  const picker = (window as WindowWithDirPicker).showDirectoryPicker;
  if (!picker) return;
  try {
    abletonFolderHandle = await picker({ mode: 'readwrite' });
    updateHostClipsToolbar();
    renderHostClipsList();
  } catch {
    // User cancelled folder picker
  }
}

async function uploadPendingDraft(labelInputId: string): Promise<void> {
  if (!pendingDraft || micUploading || !relaySnapshot.room) return;
  micUploading = true;
  micStatusMessage = 'Uploading WAV…';
  micStatusKind = 'info';
  renderMicRecorderArea();

  const labelInput = document.getElementById(labelInputId) as HTMLInputElement | null;
  const label = (labelInput?.value || '').trim().slice(0, 36);

  try {
    const uploadUrl = resolveClipUploadUrl(relaySnapshot.room);
    const hostToken = relaySnapshot.role === 'host' ? relaySnapshot.hostToken : null;
    const res = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        ...(hostToken ? { 'X-Host-Token': hostToken } : {}),
        'X-Clip-Label': encodeURIComponent(label),
        'X-Clip-Duration': String(pendingDraft.durationMs),
        'X-Clip-Peaks': pendingDraft.peaks.join(','),
      },
      body: pendingDraft.blob,
    });

    if (!res.ok) {
      let errText = 'Could not upload clip.';
      try {
        const j = (await res.json()) as { error?: string };
        if (j.error) errText = j.error;
      } catch {
        // Keep default
      }
      micStatusMessage = errText;
      micStatusKind = 'err';
    } else {
      clearPendingDraft();
      if (labelInput) labelInput.value = '';
      micStatusMessage =
        relaySnapshot.role === 'host'
          ? '✓ Saved to Voice Clips Inbox!'
          : `✓ Sent to ${APP_NAME}!`;
      micStatusKind = 'ok';
    }
  } catch {
    micStatusMessage = 'Network error while uploading clip.';
    micStatusKind = 'err';
  } finally {
    micUploading = false;
    renderMicRecorderArea();
  }
}

function loadHostTokens(): Record<string, string> {
  try {
    const raw = localStorage.getItem(HOST_TOKENS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function saveHostToken(room: string, token: string): void {
  try {
    const tokens = loadHostTokens();
    tokens[room] = token;
    localStorage.setItem(HOST_TOKENS_KEY, JSON.stringify(tokens));
  } catch {
    // Ignore
  }
}

function getSavedHostToken(room: string): string | null {
  return loadHostTokens()[room] ?? null;
}

function loadSavedHostSliders(): SliderModel[] | null {
  try {
    const raw = readSavedSliders(localStorage, HOST_SLIDERS_KEY, APP_NAME);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return parsed.slice(0, 16).map((s, idx) => ({
      id: typeof s?.id === 'string' && s.id ? s.id : `slider-${idx + 1}`,
      name: typeof s?.name === 'string' && s.name ? s.name : `Slider ${idx + 1}`,
      channel: Math.max(1, Math.min(16, Math.round(Number(s?.channel) || 1))),
      cc: Math.max(0, Math.min(127, Math.round(Number(s?.cc) || 20))),
      value: 64,
    }));
  } catch {
    return null;
  }
}

function saveHostSliders(): void {
  try {
    localStorage.setItem(
      HOST_SLIDERS_KEY,
      JSON.stringify(sliders.map(({ id, name, channel, cc }) => ({ id, name, channel, cc }))),
    );
  } catch {
    // Ignore
  }
}

function ensureWebMidiInit(): void {
  if (midiInitialized) return;
  midiInitialized = true;
  void midi.init();
}

function hasConnectedMidiOutput(): boolean {
  if (midiSnapshot.status !== 'ready' || !midiSnapshot.selectedOutputId) return false;
  return midiSnapshot.outputs.some(
    (o) => o.id === midiSnapshot.selectedOutputId && o.state === 'connected',
  );
}

function syncAbletonPresence(): void {
  relay.setAbletonStatus(bridgeEnabled && hasConnectedMidiOutput());
}

function getUrlRoomParam(): string {
  const params = new URLSearchParams(window.location.search);
  return sanitizeRoomCode(params.get('room') || '');
}

function setUrlRoomParam(room: string): void {
  const url = new URL(window.location.href);
  if (room) url.searchParams.set('room', room);
  else url.searchParams.delete('room');
  window.history.replaceState({}, '', url.toString());
}

function getGuestInviteUrl(room: string): string {
  const url = new URL(window.location.href);
  url.search = '';
  url.searchParams.set('room', room);
  return url.toString();
}

function escapeHtml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatHex(byte: number): string {
  return (byte & 0xff).toString(16).toUpperCase().padStart(2, '0');
}

function updateMonitorPacket(channel: number, cc: number, value: number, tag: string): void {
  const el = document.getElementById('monitor-packet');
  if (!el) return;
  const status = 0xb0 | ((channel - 1) & 0x0f);
  el.textContent = `${tag} · Ch ${channel} · CC ${cc} · Val ${value} · [${formatHex(status)} ${formatHex(cc)} ${formatHex(value)}]`;
}

function blinkTxLed(): void {
  const dot = document.getElementById('midi-status-dot');
  if (!dot) return;
  dot.classList.add('tx');
  if (txBlinkTimeout !== null) window.clearTimeout(txBlinkTimeout);
  txBlinkTimeout = window.setTimeout(() => dot.classList.remove('tx'), 90);
}

function buildCcOptionsHtml(selectedCc: number): string {
  const safeSet = new Set<number>(SAFE_UNDEFINED_CCS);
  const safeItems = ALL_CC_INFOS.filter((info) => safeSet.has(info.cc));
  const standardItems = ALL_CC_INFOS.filter(
    (info) => !safeSet.has(info.cc) && info.safety === 'standard',
  );
  const vitalItems = ALL_CC_INFOS.filter(
    (info) => !safeSet.has(info.cc) && info.safety === 'vital',
  );

  const renderGroup = (label: string, items: typeof ALL_CC_INFOS) =>
    `<optgroup label="${label}">${items
      .map(
        (item) =>
          `<option value="${item.cc}" ${item.cc === selectedCc ? 'selected' : ''}>CC ${item.cc} — ${item.name}</option>`,
      )
      .join('')}</optgroup>`;

  return (
    renderGroup('★ Safe / Undefined CCs (Recommended)', safeItems) +
    renderGroup('Standard Synth & FX CCs', standardItems) +
    renderGroup('⚠ Vital / Reserved CCs (May Collide)', vitalItems)
  );
}

const relay = new RelayClient({
  onStatus: (snap) => {
    const prevRole = relaySnapshot.role;
    const prevState = relaySnapshot.state;
    relaySnapshot = snap;

    if (snap.role === 'host' && snap.hostToken && snap.room) {
      saveHostToken(snap.room, snap.hostToken);
      ensureWebMidiInit();
    }

    // Cancel guest recording immediately if host disables the page or guest mic
    if (snap.role === 'guest' && (!snap.enabled || !snap.micEnabled) && micRecorder.isRecording()) {
      micRecorder.cancel();
      clearPendingDraft();
    }

    const desiredView: 'lobby' | 'host' | 'guest' =
      snap.role === 'host' ? 'host' : snap.role === 'guest' ? 'guest' : 'lobby';

    if (renderedView !== desiredView || prevRole !== snap.role) {
      renderApp();
    } else if (desiredView === 'host') {
      updateHostHeaderUi();
    } else if (desiredView === 'guest') {
      updateGuestHeaderUi();
    } else {
      updateLobbyNotice();
    }

    if (
      prevState !== 'connected' &&
      snap.state === 'connected' &&
      snap.role === 'host' &&
      snap.peers <= 1
    ) {
      const saved = loadSavedHostSliders();
      if (saved && saved.length > 0) {
        sliders = saved;
        nextSliderNum = sliders.length + 1;
        relay.sendConfig(sliders);
        renderSlidersDeck();
      }
      syncAbletonPresence();
    }
  },
  onSlidersSync: (incoming, role) => {
    if (role === 'host') {
      const hostList = incoming as HostSliderState[];
      if (hostList.length > 0) {
        sliders = hostList.map((s, idx) => ({
          id: s.id || `slider-${idx + 1}`,
          name: s.name || `Slider ${idx + 1}`,
          channel: Math.max(1, Math.min(16, Math.round(s.channel))),
          cc: Math.max(0, Math.min(127, Math.round(s.cc))),
          value: Math.max(0, Math.min(127, Math.round(s.value))),
        }));
        nextSliderNum = Math.max(nextSliderNum, sliders.length + 1);
      }
    } else {
      const guestList = incoming as GuestSliderState[];
      sliders = guestList.map((s, idx) => ({
        id: s.id || `slider-${idx + 1}`,
        name: s.name || `Slider ${idx + 1}`,
        channel: 1,
        cc: 20,
        value: Math.max(0, Math.min(127, Math.round(s.value))),
      }));
    }
    renderSlidersDeck();
  },
  onRemoteCc: (payload) => {
    const target = sliders.find((s) => s.id === payload.sliderId);
    if (!target) return;
    if (typeof payload.channel === 'number') target.channel = payload.channel;
    if (typeof payload.cc === 'number') target.cc = payload.cc;

    const isHost = relaySnapshot.role === 'host';
    applySliderValue(target, payload.value, {
      sendMidi: isHost && bridgeEnabled,
      forceMidi: isHost && payload.force,
      sendToRelay: false,
      monitorTag: isHost
        ? bridgeEnabled && hasConnectedMidiOutput()
          ? 'GUEST → ABLETON'
          : 'GUEST IN'
        : undefined,
    });
  },
  onClipsInit: (clips) => {
    voiceClips = clips;
    if (renderedView === 'host') {
      renderHostClipsList();
    }
  },
  onClipAdded: (clip) => {
    voiceClips = [clip, ...voiceClips.filter((c) => c.id !== clip.id)];
    if (renderedView === 'host') {
      renderHostClipsList();
      if (autoSaveToFolder && abletonFolderHandle) {
        void saveClipToAbletonFolder(clip);
      }
    }
  },
  onClipDeleted: (clipId) => {
    voiceClips = voiceClips.filter((c) => c.id !== clipId);
    savedToFolderIds.delete(clipId);
    if (activePlayingKey === `clip:${clipId}`) {
      stopActiveAudio();
    }
    if (renderedView === 'host') {
      renderHostClipsList();
    }
  },
  onClipsCleared: () => {
    voiceClips = [];
    savedToFolderIds.clear();
    if (activePlayingKey?.startsWith('clip:')) {
      stopActiveAudio();
    }
    if (renderedView === 'host') {
      renderHostClipsList();
    }
  },
});

function applySliderValue(
  slider: SliderModel,
  nextVal: number,
  options: {
    sendMidi: boolean;
    forceMidi?: boolean;
    sendToRelay: boolean;
    monitorTag?: string;
  },
): void {
  const clamped = Math.max(0, Math.min(127, Math.round(nextVal)));
  const changed = slider.value !== clamped;
  slider.value = clamped;

  const refs = sliderDomMap.get(slider.id);
  if (refs) {
    const pct = (clamped / 127) * 100;
    refs.fill.style.width = `${pct}%`;
    refs.thumb.style.left = `${pct}%`;
    refs.valNum.textContent = String(clamped);
    refs.track.setAttribute('aria-valuenow', String(clamped));
  }

  let midiSent = false;
  if (options.sendMidi && (changed || options.forceMidi)) {
    midiSent = midi.sendCC(slider.channel, slider.cc, clamped, Boolean(options.forceMidi));
    if (midiSent) blinkTxLed();
  }

  if (options.sendToRelay && relaySnapshot.state === 'connected' && (changed || options.forceMidi)) {
    relay.sendCc(slider.id, clamped, Boolean(options.forceMidi));
  }

  if (relaySnapshot.role === 'host' && (changed || options.forceMidi)) {
    const tag = options.monitorTag ?? (midiSent ? 'HOST → ABLETON' : 'HOST');
    updateMonitorPacket(slider.channel, slider.cc, clamped, tag);
  }
}

function attachFaderInteractions(slider: SliderModel, track: HTMLElement): void {
  const isLockedForThisUser = () => relaySnapshot.role === 'guest' && !relaySnapshot.enabled;

  const valueFromClientX = (clientX: number): number => {
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return slider.value;
    const ratio = (clientX - rect.left) / rect.width;
    return Math.round(Math.max(0, Math.min(1, ratio)) * 127);
  };

  let dragging = false;

  const sendUpdate = (val: number, force = false) => {
    if (isLockedForThisUser()) return;
    applySliderValue(slider, val, {
      sendMidi: relaySnapshot.role === 'host',
      forceMidi: force && relaySnapshot.role === 'host',
      sendToRelay: true,
    });
  };

  track.addEventListener('pointerdown', (e) => {
    if (isLockedForThisUser()) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    dragging = true;
    track.setPointerCapture(e.pointerId);
    track.focus();
    sendUpdate(valueFromClientX(e.clientX));
  });

  track.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    if (isLockedForThisUser()) {
      dragging = false;
      return;
    }
    sendUpdate(valueFromClientX(e.clientX));
  });

  const endDrag = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    try {
      track.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore
    }
  };
  track.addEventListener('pointerup', endDrag);
  track.addEventListener('pointercancel', endDrag);

  track.addEventListener('dblclick', (e) => {
    if (isLockedForThisUser()) return;
    sendUpdate(e.altKey ? 0 : 64, true);
  });

  track.addEventListener(
    'wheel',
    (e) => {
      if (isLockedForThisUser()) return;
      e.preventDefault();
      const step = e.shiftKey ? 5 : 1;
      const dir = e.deltaY < 0 ? 1 : -1;
      sendUpdate(slider.value + dir * step);
    },
    { passive: false },
  );

  track.addEventListener('keydown', (e) => {
    if (isLockedForThisUser()) return;
    const step = e.shiftKey ? 10 : 1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      sendUpdate(slider.value + step);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      sendUpdate(slider.value - step);
    } else if (e.key === 'Home') {
      e.preventDefault();
      sendUpdate(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      sendUpdate(127);
    }
  });
}

function addSlider(): void {
  if (relaySnapshot.role !== 'host') return;
  const preferredCh = sliders[sliders.length - 1]?.channel ?? 1;
  const nextCc = pickNextSafeCc(sliders, preferredCh);
  const id = `slider-${Date.now()}-${nextSliderNum}`;
  sliders.push({
    id,
    name: `Slider ${nextSliderNum}`,
    channel: preferredCh,
    cc: nextCc,
    value: 64,
  });
  nextSliderNum++;
  saveHostSliders();
  renderSlidersDeck();
  relay.sendConfig(sliders);
}

function removeSlider(id: string): void {
  if (relaySnapshot.role !== 'host' || sliders.length <= 1) return;
  sliders = sliders.filter((s) => s.id !== id);
  saveHostSliders();
  renderSlidersDeck();
  relay.sendConfig(sliders);
}

function renderSlidersDeck(): void {
  const listEl = document.getElementById('sliders-list');
  if (!listEl) return;

  listEl.innerHTML = '';
  sliderDomMap.clear();

  const isHost = relaySnapshot.role === 'host';
  listEl.classList.toggle('guest-disabled', !isHost && !relaySnapshot.enabled);

  if (sliders.length === 0) {
    listEl.innerHTML = `<div class="empty-state">Waiting for the host to add sliders…</div>`;
    return;
  }

  const duplicateIds = isHost ? findDuplicateIds(sliders) : new Set<string>();

  for (const slider of sliders) {
    const card = document.createElement('section');
    const isCollision = duplicateIds.has(slider.id);
    card.className = `slider-card${isCollision ? ' collision' : ''}`;
    const pct = (slider.value / 127) * 100;

    if (isHost) {
      const ccInfo = getCcInfo(slider.cc);
      let pillClass: string = ccInfo.safety;
      let pillText =
        ccInfo.safety === 'safe'
          ? `Safe · CC ${slider.cc} is undefined (won't collide with sustain/volume/pan)`
          : ccInfo.safety === 'vital'
            ? `⚠ Vital CC · ${ccInfo.name}${ccInfo.note ? ` — ${ccInfo.note}` : ''}`
            : `Standard · ${ccInfo.name}${ccInfo.note ? ` — ${ccInfo.note}` : ''}`;

      if (isCollision) {
        pillClass = 'collision';
        pillText = `Collision · Another slider is also set to Ch ${slider.channel} CC ${slider.cc}`;
      }

      const channelOptions = Array.from({ length: 16 }, (_, i) => {
        const ch = i + 1;
        return `<option value="${ch}" ${ch === slider.channel ? 'selected' : ''}>Ch ${ch}</option>`;
      }).join('');

      card.innerHTML = `
        <div class="slider-top">
          <input
            type="text"
            class="slider-name"
            value="${escapeHtml(slider.name)}"
            aria-label="Slider name"
            maxlength="32"
          />

          <div class="slider-routing">
            <div class="field-inline">
              <label>MIDI</label>
              <select class="ch-select" aria-label="MIDI Channel">${channelOptions}</select>
            </div>
            <div class="field-inline">
              <label>CC</label>
              <select class="cc-select" aria-label="MIDI CC Number">${buildCcOptionsHtml(slider.cc)}</select>
            </div>
            <button
              type="button"
              class="btn btn-accent btn-map"
              title="Sends a single clean CC message into Ableton for Cmd/Ctrl+M MIDI Map mode"
            >
              MIDI Map
            </button>
            ${
              sliders.length > 1
                ? `<button type="button" class="btn btn-icon btn-remove" title="Remove slider">✕</button>`
                : ''
            }
          </div>
        </div>

        <div class="badge-row">
          <span class="pill ${pillClass}">${escapeHtml(pillText)}</span>
          <span class="hint-text">Ch ${slider.channel} · CC ${slider.cc}</span>
        </div>

        <div class="fader-row">
          <div class="fader-track-wrap">
            <div
              class="fader-track"
              role="slider"
              tabindex="0"
              aria-label="${escapeHtml(slider.name)}"
              aria-valuemin="0"
              aria-valuemax="127"
              aria-valuenow="${slider.value}"
            >
              <div class="fader-fill" style="width: ${pct}%"></div>
              <div class="fader-thumb" style="left: ${pct}%"></div>
            </div>
            <div class="fader-ticks">
              <span>0</span><span>32</span><span>64</span><span>96</span><span>127</span>
            </div>
          </div>

          <div class="value-readout">
            <span class="val-num">${slider.value}</span>
            <span class="val-sub">0–127</span>
          </div>
        </div>
      `;

      const nameInput = card.querySelector('.slider-name') as HTMLInputElement;
      const chSelect = card.querySelector('.ch-select') as HTMLSelectElement;
      const ccSelect = card.querySelector('.cc-select') as HTMLSelectElement;
      const mapBtn = card.querySelector('.btn-map') as HTMLButtonElement;
      const removeBtn = card.querySelector('.btn-remove') as HTMLButtonElement | null;

      nameInput.addEventListener('change', () => {
        slider.name = nameInput.value.trim() || 'Slider';
        saveHostSliders();
        relay.sendConfig(sliders);
      });

      chSelect.addEventListener('change', () => {
        slider.channel = Number(chSelect.value);
        saveHostSliders();
        renderSlidersDeck();
        relay.sendConfig(sliders);
      });

      ccSelect.addEventListener('change', () => {
        slider.cc = Number(ccSelect.value);
        saveHostSliders();
        renderSlidersDeck();
        relay.sendConfig(sliders);
      });

      mapBtn.addEventListener('click', () => {
        applySliderValue(slider, slider.value, {
          sendMidi: true,
          forceMidi: true,
          sendToRelay: false,
          monitorTag: 'MIDI MAP',
        });
        const orig = mapBtn.textContent;
        mapBtn.textContent = `Sent CC ${slider.cc}!`;
        window.setTimeout(() => {
          mapBtn.textContent = orig;
        }, 650);
      });

      removeBtn?.addEventListener('click', () => removeSlider(slider.id));
    } else {
      card.innerHTML = `
        <h3 class="guest-slider-title">${escapeHtml(slider.name)}</h3>
        <div class="fader-row">
          <div class="fader-track-wrap">
            <div
              class="fader-track"
              role="slider"
              tabindex="${relaySnapshot.enabled ? '0' : '-1'}"
              aria-label="${escapeHtml(slider.name)}"
              aria-valuemin="0"
              aria-valuemax="127"
              aria-valuenow="${slider.value}"
              aria-disabled="${relaySnapshot.enabled ? 'false' : 'true'}"
            >
              <div class="fader-fill" style="width: ${pct}%"></div>
              <div class="fader-thumb" style="left: ${pct}%"></div>
            </div>
            <div class="fader-ticks">
              <span>0</span><span>32</span><span>64</span><span>96</span><span>127</span>
            </div>
          </div>

          <div class="value-readout">
            <span class="val-num">${slider.value}</span>
            <span class="val-sub">0–127</span>
          </div>
        </div>
      `;
    }

    const track = card.querySelector('.fader-track') as HTMLElement;
    const fill = card.querySelector('.fader-fill') as HTMLElement;
    const thumb = card.querySelector('.fader-thumb') as HTMLElement;
    const valNum = card.querySelector('.val-num') as HTMLElement;

    attachFaderInteractions(slider, track);
    sliderDomMap.set(slider.id, { track, fill, thumb, valNum });
    listEl.appendChild(card);
  }
}

function renderMicRecorderArea(): void {
  const container = document.getElementById('mic-recorder-slot');
  if (!container) return;

  const isHost = relaySnapshot.role === 'host';
  const isRecording = micRecorder.isRecording();
  const isLockedGuest = !isHost && (!relaySnapshot.enabled || !relaySnapshot.micEnabled);
  const labelInputId = 'mic-clip-label';
  const existingLabel = (document.getElementById(labelInputId) as HTMLInputElement | null)?.value ?? '';

  container.innerHTML = `
    <div class="mic-card">
      <div class="mic-row">
        <input
          id="${labelInputId}"
          class="mic-label-input"
          type="text"
          maxlength="36"
          placeholder="Clip name (optional, e.g. Yeah!)"
          value="${escapeHtml(existingLabel)}"
          ${isLockedGuest || micUploading ? 'disabled' : ''}
        />
        <button
          id="btn-mic-record"
          type="button"
          class="btn btn-mic-rec ${isRecording ? 'recording' : ''}"
          ${isLockedGuest || micUploading ? 'disabled' : ''}
        >
          ${isRecording ? `■ Stop (${(micElapsedMs / 1000).toFixed(1)}s / ${MAX_CLIP_SECONDS}s)` : `● Record Mic (max ${MAX_CLIP_SECONDS}s)`}
        </button>
      </div>

      ${
        isRecording
          ? `<div class="mic-meter-wrap"><div id="mic-meter-fill" class="mic-meter-fill"></div></div>`
          : ''
      }

      ${
        pendingDraft && !isRecording
          ? `
            <div class="mic-row">
              ${renderWaveformHtml(pendingDraft.peaks)}
              <button id="btn-draft-play" type="button" class="btn">
                ${activePlayingKey === 'draft' ? '■ Stop' : '▶ Preview'}
              </button>
              <button id="btn-draft-send" type="button" class="btn btn-primary" ${micUploading ? 'disabled' : ''}>
                ${micUploading ? 'Sending…' : isHost ? '↑ Save to Inbox' : `↑ Send to ${APP_NAME}`}
              </button>
              <button id="btn-draft-discard" type="button" class="btn" ${micUploading ? 'disabled' : ''}>
                Discard
              </button>
            </div>
          `
          : ''
      }

      ${
        micStatusMessage
          ? `<div class="mic-status-text ${micStatusKind}">${escapeHtml(micStatusMessage)}</div>`
          : ''
      }
    </div>
  `;

  document.getElementById('btn-mic-record')?.addEventListener('click', () => {
    if (micRecorder.isRecording()) {
      micRecorder.stop();
    } else {
      micStatusMessage = '';
      micElapsedMs = 0;
      clearPendingDraft();
      void micRecorder.start().then((started) => {
        if (started) renderMicRecorderArea();
      });
    }
  });

  document.getElementById('btn-draft-play')?.addEventListener('click', () => {
    if (!pendingDraftUrl) return;
    togglePlayUrl('draft', pendingDraftUrl, renderMicRecorderArea);
  });

  document.getElementById('btn-draft-send')?.addEventListener('click', () => {
    void uploadPendingDraft(labelInputId);
  });

  document.getElementById('btn-draft-discard')?.addEventListener('click', () => {
    clearPendingDraft();
    micStatusMessage = '';
    renderMicRecorderArea();
  });
}

function updateHostClipsToolbar(): void {
  const linkBtn = document.getElementById('btn-link-folder') as HTMLButtonElement | null;
  const autoBtn = document.getElementById('btn-autosave-folder') as HTMLButtonElement | null;
  const clearBtn = document.getElementById('btn-clear-clips') as HTMLButtonElement | null;

  const supportsPicker = Boolean((window as WindowWithDirPicker).showDirectoryPicker);

  if (linkBtn) {
    if (!supportsPicker) {
      linkBtn.disabled = true;
      linkBtn.textContent = 'Folder Sync (Chrome/Edge only)';
    } else if (abletonFolderHandle) {
      linkBtn.className = 'btn btn-safe';
      linkBtn.textContent = `📁 ${abletonFolderHandle.name}`;
    } else {
      linkBtn.className = 'btn btn-accent';
      linkBtn.textContent = '📁 Link Ableton Folder';
    }
  }

  if (autoBtn) {
    autoBtn.disabled = !abletonFolderHandle;
    autoBtn.className = `btn ${abletonFolderHandle && autoSaveToFolder ? 'btn-safe' : ''}`;
    autoBtn.textContent = autoSaveToFolder ? 'Auto-Save: ON' : 'Auto-Save: OFF';
  }

  if (clearBtn) {
    clearBtn.disabled = voiceClips.length === 0;
  }
}

function renderHostClipsList(): void {
  updateHostClipsToolbar();
  const listEl = document.getElementById('host-clips-list');
  if (!listEl) return;

  if (voiceClips.length === 0) {
    listEl.innerHTML = `<div class="empty-state">No voice clips yet. Guests (or you) can record 16-bit WAV clips above — link an Ableton Places folder for 1-click drop into Ableton Live!</div>`;
    return;
  }

  listEl.innerHTML = '';
  const room = relaySnapshot.room;

  for (const clip of voiceClips) {
    const fileUrl = resolveClipFileUrl(clip.id, room, clip.key, false);
    const downloadUrl = resolveClipFileUrl(clip.id, room, clip.key, true);
    const isPlaying = activePlayingKey === `clip:${clip.id}`;
    const isSaved = savedToFolderIds.has(clip.id);

    const card = document.createElement('div');
    card.className = 'clip-card';
    card.draggable = true;
    card.title = 'Drag to Desktop/Explorer/Finder, or click Save to Ableton Folder';

    card.addEventListener('dragstart', (e) => {
      if (!e.dataTransfer) return;
      // Enables Chrome/Edge direct drag-to-Desktop/Finder/Explorer as a real .wav file
      e.dataTransfer.setData('DownloadURL', `audio/wav:${clip.filename}:${fileUrl}`);
      e.dataTransfer.setData('text/plain', clip.filename);
    });

    card.innerHTML = `
      <div class="clip-info">
        ${renderWaveformHtml(clip.peaks)}
        <div class="clip-meta">
          <span class="clip-title">${escapeHtml(clip.label)}</span>
          <span class="clip-sub">${escapeHtml(clip.filename)} · ${(clip.durationMs / 1000).toFixed(1)}s · ${formatKb(clip.sizeBytes)} · ${clip.fromRole === 'host' ? 'Host' : 'Guest'}</span>
        </div>
      </div>

      <div class="clip-actions">
        <button type="button" class="btn btn-clip-play">${isPlaying ? '■ Stop' : '▶ Play'}</button>
        ${
          abletonFolderHandle
            ? `<button type="button" class="btn ${isSaved ? 'btn-safe' : 'btn-accent'} btn-clip-folder">
                 ${isSaved ? '✓ In Folder' : '→ Save to Folder'}
               </button>`
            : ''
        }
        <a class="btn" href="${escapeHtml(downloadUrl)}" download="${escapeHtml(clip.filename)}">↓ .wav</a>
        <button type="button" class="btn btn-icon btn-clip-del" title="Delete clip">✕</button>
      </div>
    `;

    card.querySelector('.btn-clip-play')?.addEventListener('click', () => {
      togglePlayUrl(`clip:${clip.id}`, fileUrl, renderHostClipsList);
    });

    card.querySelector('.btn-clip-folder')?.addEventListener('click', () => {
      void saveClipToAbletonFolder(clip);
    });

    card.querySelector('.btn-clip-del')?.addEventListener('click', () => {
      relay.sendDeleteClip(clip.id);
    });

    listEl.appendChild(card);
  }
}

function updateMidiBar(): void {
  const dot = document.getElementById('midi-status-dot');
  const select = document.getElementById('midi-output-select') as HTMLSelectElement | null;
  const bridgeBtn = document.getElementById('btn-bridge-toggle') as HTMLButtonElement | null;
  const notice = document.getElementById('midi-notice');
  if (!dot || !select || !bridgeBtn || !notice) return;

  const connectedOutputs = midiSnapshot.outputs.filter((o) => o.state === 'connected');
  dot.className = 'status-dot';
  if (hasConnectedMidiOutput()) {
    dot.classList.add('connected');
  } else if (midiSnapshot.status === 'unsupported' || midiSnapshot.status === 'denied') {
    dot.classList.add('warn');
  }

  if (midiSnapshot.status === 'pending') {
    select.innerHTML = `<option value="">Connecting Web MIDI…</option>`;
    select.disabled = true;
  } else if (midiSnapshot.status === 'unsupported') {
    select.innerHTML = `<option value="">Web MIDI unavailable</option>`;
    select.disabled = true;
  } else if (midiSnapshot.status === 'denied') {
    select.innerHTML = `<option value="">MIDI permission denied</option>`;
    select.disabled = true;
  } else if (connectedOutputs.length === 0) {
    select.innerHTML = `<option value="">No MIDI outputs found</option>`;
    select.disabled = true;
  } else {
    select.disabled = false;
    select.innerHTML = connectedOutputs
      .map(
        (o) =>
          `<option value="${escapeHtml(o.id)}" ${o.id === midiSnapshot.selectedOutputId ? 'selected' : ''}>${escapeHtml(o.name)}</option>`,
      )
      .join('');
  }

  const midiReady = hasConnectedMidiOutput();
  bridgeBtn.disabled = !midiReady;
  bridgeBtn.className = `btn ${midiReady && bridgeEnabled ? 'btn-safe' : ''}`;
  bridgeBtn.textContent = !midiReady
    ? 'Ableton Bridge (No MIDI Out)'
    : bridgeEnabled
      ? 'Ableton Bridge: ON'
      : 'Ableton Bridge: OFF';

  if (midiSnapshot.errorMessage) {
    notice.style.display = 'block';
    notice.className = 'notice warn';
    notice.textContent = midiSnapshot.errorMessage;
  } else if (midiSnapshot.status === 'ready' && connectedOutputs.length === 0) {
    notice.style.display = 'block';
    notice.className = 'notice';
    notice.innerHTML =
      'No virtual MIDI ports detected yet. Click <strong>Ableton Setup</strong> above to enable <strong>IAC Driver</strong> (macOS) or <strong>loopMIDI</strong> (Windows).';
  } else {
    notice.style.display = 'none';
  }

  syncAbletonPresence();
}

function updateHostHeaderUi(): void {
  const bar = document.getElementById('host-control-bar');
  const toggleBtn = document.getElementById('btn-master-toggle') as HTMLButtonElement | null;
  const micToggleBtn = document.getElementById('btn-guest-mic-toggle') as HTMLButtonElement | null;
  const presenceEl = document.getElementById('host-presence');
  const latencyEl = document.getElementById('host-latency');
  const pauseInput = document.getElementById('pause-msg-input') as HTMLInputElement | null;
  const disabledNotice = document.getElementById('host-disabled-notice');

  if (bar) bar.classList.toggle('page-disabled', !relaySnapshot.enabled);

  if (toggleBtn) {
    if (relaySnapshot.enabled) {
      toggleBtn.className = 'btn btn-danger';
      toggleBtn.textContent = '⏸ Disable Page for Guests';
    } else {
      toggleBtn.className = 'btn btn-safe';
      toggleBtn.textContent = '▶ Re-enable Page for Guests';
    }
  }

  if (micToggleBtn) {
    micToggleBtn.className = `btn ${relaySnapshot.micEnabled ? 'btn-safe' : ''}`;
    micToggleBtn.textContent = relaySnapshot.micEnabled ? '🎙 Guest Mic: ON' : '🎙 Guest Mic: OFF';
  }

  if (presenceEl) {
    if (relaySnapshot.state === 'connected') {
      const g = relaySnapshot.guests;
      presenceEl.className = relaySnapshot.enabled ? 'pill safe' : 'pill paused';
      presenceEl.textContent = `${g} ${g === 1 ? 'guest' : 'guests'} online · ${relaySnapshot.enabled ? 'LIVE' : 'DISABLED'}`;
    } else {
      presenceEl.className = 'pill vital';
      presenceEl.textContent = relaySnapshot.errorMessage || 'Reconnecting…';
    }
  }

  if (latencyEl) {
    latencyEl.textContent =
      relaySnapshot.state === 'connected' && relaySnapshot.latencyMs !== null
        ? `${relaySnapshot.latencyMs} ms`
        : '';
  }

  if (pauseInput && document.activeElement !== pauseInput) {
    pauseInput.value = relaySnapshot.disabledMessage;
  }

  if (disabledNotice) {
    disabledNotice.style.display = relaySnapshot.enabled ? 'none' : 'block';
  }
}

function updateGuestHeaderUi(): void {
  const dot = document.getElementById('guest-status-dot');
  const pill = document.getElementById('guest-status-pill');
  const banner = document.getElementById('guest-paused-banner');
  const listEl = document.getElementById('sliders-list');
  const micSection = document.getElementById('guest-mic-section');

  const isLive = relaySnapshot.state === 'connected' && relaySnapshot.enabled;

  if (dot) {
    dot.className = `status-dot${isLive ? ' connected' : ''}`;
  }

  if (pill) {
    if (relaySnapshot.state !== 'connected') {
      pill.className = 'pill vital';
      pill.textContent = 'Connecting…';
    } else if (relaySnapshot.enabled) {
      pill.className = 'pill safe';
      pill.textContent = 'Live';
    } else {
      pill.className = 'pill paused';
      pill.textContent = 'Paused';
    }
  }

  if (banner) {
    if (relaySnapshot.state === 'connected' && !relaySnapshot.enabled) {
      banner.style.display = 'block';
      banner.textContent = relaySnapshot.disabledMessage || PAUSED_MESSAGE;
    } else {
      banner.style.display = 'none';
    }
  }

  if (listEl) {
    listEl.classList.toggle('guest-disabled', !isLive);
    for (const refs of sliderDomMap.values()) {
      refs.track.tabIndex = isLive ? 0 : -1;
      refs.track.setAttribute('aria-disabled', isLive ? 'false' : 'true');
    }
  }

  if (micSection) {
    micSection.style.display = relaySnapshot.micEnabled ? 'flex' : 'none';
    micSection.classList.toggle('guest-disabled', !isLive);
    renderMicRecorderArea();
  }
}

function updateLobbyNotice(): void {
  const notice = document.getElementById('lobby-notice');
  if (!notice) return;
  if (relaySnapshot.state === 'error' && relaySnapshot.errorMessage) {
    notice.style.display = 'block';
    notice.className = 'notice error';
    notice.textContent = relaySnapshot.errorMessage;
  } else if (relaySnapshot.state === 'connecting') {
    notice.style.display = 'block';
    notice.className = 'notice';
    notice.textContent = `Connecting to room "${relaySnapshot.room}"…`;
  } else {
    notice.style.display = 'none';
  }
}

function startHostSession(rawCode: string): void {
  const code = sanitizeRoomCode(rawCode) || generateRoomCode();
  const savedToken = getSavedHostToken(code);
  setUrlRoomParam(code);
  ensureWebMidiInit();
  relay.connect(code, 'create', savedToken);
}

function joinGuestSession(rawCode: string): void {
  const code = sanitizeRoomCode(rawCode);
  if (!code) {
    relay.connect('', 'join');
    return;
  }
  const savedToken = getSavedHostToken(code);
  setUrlRoomParam(code);
  if (savedToken) {
    ensureWebMidiInit();
    relay.connect(code, 'create', savedToken);
  } else {
    relay.connect(code, 'join');
  }
}

function leaveSession(): void {
  micRecorder.cancel();
  clearPendingDraft();
  stopActiveAudio();
  voiceClips = [];
  savedToFolderIds.clear();
  relay.disconnect(true);
  setUrlRoomParam('');
  renderApp();
}

function renderLobby(app: HTMLElement): void {
  renderedView = 'lobby';
  app.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand">
          <img class="brand-icon" src="./icon.svg" alt="${APP_NAME} icon" />
          <div>
            <h1>${APP_NAME}</h1>
            <p>Live Stream MIDI Sliders &amp; Voice Clips for Ableton Live</p>
          </div>
        </div>
      </header>

      <div id="lobby-notice" class="notice" style="display: none"></div>

      <section class="lobby-grid">
        <div class="lobby-card host-card">
          <h2>Host a Session (Admin)</h2>
          <p>
            Create a room with full Ableton Live control — add sliders, pick collision-safe MIDI CCs,
            receive live WAV voice clips, and disable/re-enable the page for viewers anytime.
          </p>
          <div class="lobby-form">
            <input
              id="host-room-input"
              class="text-input"
              type="text"
              placeholder="Optional room name (or leave blank)"
              maxlength="48"
              autocomplete="off"
              spellcheck="false"
            />
            <button id="btn-create-host" type="button" class="btn btn-primary">
              Create Live Room as Host
            </button>
          </div>
        </div>

        <div class="lobby-card">
          <h2>Join a Jam Session</h2>
          <p>
            Have a room code from ${APP_NAME}? Jump straight in to control the live sliders and send voice clips.
          </p>
          <div class="lobby-form">
            <input
              id="guest-room-input"
              class="text-input"
              type="text"
              placeholder="Enter room code (e.g. ${ROOM_PREFIX}-abc123)"
              maxlength="48"
              autocomplete="off"
              spellcheck="false"
            />
            <button id="btn-join-guest" type="button" class="btn">
              Join Session
            </button>
          </div>
        </div>
      </section>
    </div>
  `;

  const hostInput = document.getElementById('host-room-input') as HTMLInputElement;
  const guestInput = document.getElementById('guest-room-input') as HTMLInputElement;

  document.getElementById('btn-create-host')?.addEventListener('click', () => {
    startHostSession(hostInput.value);
  });
  hostInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') startHostSession(hostInput.value);
  });

  document.getElementById('btn-join-guest')?.addEventListener('click', () => {
    joinGuestSession(guestInput.value);
  });
  guestInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') joinGuestSession(guestInput.value);
  });

  updateLobbyNotice();
}

function renderHostView(app: HTMLElement): void {
  renderedView = 'host';
  app.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand">
          <img class="brand-icon" src="./icon.svg" alt="${APP_NAME} icon" />
          <div>
            <div class="brand-title-row">
              <h1>${APP_NAME}</h1>
              <span class="role-badge">Host</span>
            </div>
            <p>Live Stream MIDI Bridge &amp; Voice Clips Console</p>
          </div>
        </div>

        <div class="midi-bar">
          <div class="field-inline">
            <span id="midi-status-dot" class="status-dot"></span>
            <label for="midi-output-select">MIDI Out</label>
            <select id="midi-output-select" aria-label="Live MIDI Output Port"></select>
          </div>
          <button id="btn-bridge-toggle" type="button" class="btn">Ableton Bridge</button>
          <button id="btn-guide" type="button" class="btn">Ableton Setup</button>
          <button id="btn-leave" type="button" class="btn">Leave</button>
        </div>
      </header>

      <section id="host-control-bar" class="host-control-bar">
        <div class="host-row">
          <div class="host-group">
            <span class="room-code-chip">Room: ${escapeHtml(relaySnapshot.room)}</span>
            <button id="btn-copy-invite" type="button" class="btn btn-accent">Copy Guest Link</button>
            <span id="host-presence" class="pill safe">0 guests online</span>
            <span id="host-latency" class="latency-tag"></span>
          </div>

          <div class="host-group">
            <button id="btn-guest-mic-toggle" type="button" class="btn btn-safe">🎙 Guest Mic: ON</button>
            <button id="btn-master-toggle" type="button" class="btn btn-danger">
              ⏸ Disable Page for Guests
            </button>
          </div>
        </div>

        <div class="host-row">
          <div class="field-inline" style="flex: 1">
            <label for="pause-msg-input">Paused Message</label>
            <input
              id="pause-msg-input"
              class="pause-msg-input"
              type="text"
              maxlength="120"
              value="${escapeHtml(relaySnapshot.disabledMessage)}"
            />
          </div>
        </div>
      </section>

      <div id="host-disabled-notice" class="notice warn" style="display: none">
        <strong>Guest page is currently DISABLED (greyed out).</strong> Viewers cannot move sliders or record clips until you click <em>Re-enable Page for Guests</em>.
      </div>

      <div id="midi-notice" class="notice" style="display: none"></div>

      <section id="guide-panel" class="guide-panel" style="display: none">
        <h2>Ableton Live Setup (Host)</h2>
        <div class="guide-grid">
          <div class="guide-card">
            <h3>1. Virtual MIDI Port</h3>
            <ul>
              <li><strong>macOS:</strong> Audio MIDI Setup → Show MIDI Studio → double-click <code>IAC Driver</code> → <em>Device is online</em>.</li>
              <li><strong>Windows:</strong> Install free <code>loopMIDI</code> and add a port named <code>${APP_NAME}</code>.</li>
              <li>In Ableton Settings → <strong>Link, Tempo &amp; MIDI</strong>, enable <code>Track</code> &amp; <code>Remote</code> on that Input.</li>
            </ul>
          </div>
          <div class="guide-card">
            <h3>2. Instant Voice Clips in Ableton</h3>
            <ol>
              <li>Pin a folder (e.g. <code>${APP_NAME}-clips</code>) in Ableton’s <strong>Places</strong> sidebar.</li>
              <li>Click <strong>📁 Link Ableton Folder</strong> below and choose that same folder.</li>
              <li>Click <strong>→ Save to Folder</strong> (or enable <strong>Auto-Save</strong>) — <code>.wav</code> clips appear directly inside Ableton’s sidebar ready to drag onto a track!</li>
            </ol>
          </div>
          <div class="guide-card">
            <h3>3. Map &amp; Control Safely</h3>
            <ol>
              <li>Keep sliders on green <strong>Safe CCs</strong> (<code>CC 20–31</code>, <code>102–119</code>).</li>
              <li>In Ableton, press <code>Cmd/Ctrl + M</code>, click a knob, then click <strong>MIDI Map</strong>.</li>
              <li>Use <strong>Disable Page for Guests</strong> anytime to focus viewers back on the stream.</li>
            </ol>
          </div>
        </div>
      </section>

      <div class="deck-header">
        <h2>Sliders (0–127)</h2>
        <button id="btn-add-slider" type="button" class="btn btn-accent">+ Add Slider</button>
      </div>

      <main id="sliders-list" class="sliders-list"></main>

      <section class="clips-section">
        <div class="clips-toolbar">
          <div class="deck-header" style="padding: 0">
            <h2>Voice Clips Inbox (.wav)</h2>
          </div>
          <div class="clips-toolbar-actions">
            <button id="btn-link-folder" type="button" class="btn btn-accent">📁 Link Ableton Folder</button>
            <button id="btn-autosave-folder" type="button" class="btn" disabled>Auto-Save: OFF</button>
            <button id="btn-clear-clips" type="button" class="btn" disabled>Clear All</button>
          </div>
        </div>

        <div id="mic-recorder-slot"></div>
        <div id="host-clips-list" class="clips-list"></div>
        <span class="drag-hint">Tip: Link an Ableton Places folder for 1-click drop into Ableton, or drag any clip card onto your Desktop/Explorer/Finder.</span>
      </section>

      <footer class="footer-monitor">
        <span id="monitor-packet" class="monitor-packet">Ready · Share Guest Link or click MIDI Map</span>
        <span>Safe defaults: CC 20–31 &amp; 102–119 · 16-bit 44.1 kHz WAV</span>
      </footer>
    </div>
  `;

  const outputSelect = document.getElementById('midi-output-select') as HTMLSelectElement;
  outputSelect.addEventListener('change', () => {
    midi.selectOutput(outputSelect.value || null);
  });

  document.getElementById('btn-bridge-toggle')?.addEventListener('click', () => {
    bridgeEnabled = !bridgeEnabled;
    updateMidiBar();
  });

  const guideBtn = document.getElementById('btn-guide') as HTMLButtonElement;
  const guidePanel = document.getElementById('guide-panel') as HTMLElement;
  guideBtn.addEventListener('click', () => {
    showGuide = !showGuide;
    guidePanel.style.display = showGuide ? 'block' : 'none';
  });

  document.getElementById('btn-leave')?.addEventListener('click', leaveSession);

  const copyBtn = document.getElementById('btn-copy-invite') as HTMLButtonElement;
  copyBtn.addEventListener('click', async () => {
    const inviteUrl = getGuestInviteUrl(relaySnapshot.room);
    try {
      await navigator.clipboard.writeText(inviteUrl);
      const orig = copyBtn.textContent;
      copyBtn.textContent = 'Copied Guest Link!';
      window.setTimeout(() => {
        copyBtn.textContent = orig;
      }, 1300);
    } catch {
      window.prompt('Share this guest link:', inviteUrl);
    }
  });

  const pauseInput = document.getElementById('pause-msg-input') as HTMLInputElement;
  document.getElementById('btn-master-toggle')?.addEventListener('click', () => {
    relay.sendSetEnabled(!relaySnapshot.enabled, pauseInput.value);
  });
  pauseInput.addEventListener('change', () => {
    relay.sendSetEnabled(relaySnapshot.enabled, pauseInput.value);
  });

  document.getElementById('btn-guest-mic-toggle')?.addEventListener('click', () => {
    relay.sendSetMicEnabled(!relaySnapshot.micEnabled);
  });

  document.getElementById('btn-add-slider')?.addEventListener('click', addSlider);
  document.getElementById('btn-link-folder')?.addEventListener('click', () => {
    void linkAbletonFolder();
  });
  document.getElementById('btn-autosave-folder')?.addEventListener('click', () => {
    if (!abletonFolderHandle) return;
    autoSaveToFolder = !autoSaveToFolder;
    updateHostClipsToolbar();
  });
  document.getElementById('btn-clear-clips')?.addEventListener('click', () => {
    relay.sendClearClips();
  });

  updateMidiBar();
  updateHostHeaderUi();
  renderSlidersDeck();
  renderMicRecorderArea();
  renderHostClipsList();
}

function renderGuestView(app: HTMLElement): void {
  renderedView = 'guest';
  app.innerHTML = `
    <div class="shell guest-shell">
      <header class="topbar">
        <div class="brand">
          <img class="brand-icon" src="./icon.svg" alt="${APP_NAME} icon" />
          <div>
            <h1>${APP_NAME}</h1>
            <p>Live Jam Session · ${escapeHtml(relaySnapshot.room)}</p>
          </div>
        </div>

        <div class="midi-bar">
          <span id="guest-status-dot" class="status-dot"></span>
          <span id="guest-status-pill" class="pill standard">Connecting…</span>
        </div>
      </header>

      <div id="guest-paused-banner" class="notice paused-banner" style="display: none">
        ${escapeHtml(relaySnapshot.disabledMessage)}
      </div>

      <main id="sliders-list" class="sliders-list"></main>

      <section id="guest-mic-section" class="clips-section">
        <div class="deck-header">
          <h2>Send Voice Clip</h2>
        </div>
        <div id="mic-recorder-slot"></div>
      </section>
    </div>
  `;

  updateGuestHeaderUi();
  renderSlidersDeck();
  renderMicRecorderArea();
}

function renderApp(): void {
  const app = document.getElementById('app');
  if (!app) return;

  if (relaySnapshot.role === 'host') {
    renderHostView(app);
  } else if (relaySnapshot.role === 'guest') {
    renderGuestView(app);
  } else {
    renderLobby(app);
  }
}

midi.subscribe((snap) => {
  midiSnapshot = snap;
  if (renderedView === 'host') {
    updateMidiBar();
  }
});

renderApp();

const urlRoom = getUrlRoomParam();
if (urlRoom) {
  joinGuestSession(urlRoom);
}
