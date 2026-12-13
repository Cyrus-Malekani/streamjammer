export interface MidiPortInfo {
  id: string;
  name: string;
  manufacturer: string;
  state: MIDIPortDeviceState;
}

export type WebMidiStatus = 'unsupported' | 'pending' | 'ready' | 'denied';

export interface WebMidiSnapshot {
  status: WebMidiStatus;
  errorMessage?: string;
  outputs: MidiPortInfo[];
  selectedOutputId: string | null;
}

export class WebMidiController {
  private access: MIDIAccess | null = null;
  private selectedOutputId: string | null = null;
  private status: WebMidiStatus = 'pending';
  private errorMessage: string | undefined;
  private listeners = new Set<(snapshot: WebMidiSnapshot) => void>();
  private lastSent = new Map<string, number>();

  async init(): Promise<WebMidiSnapshot> {
    if (typeof navigator === 'undefined' || typeof navigator.requestMIDIAccess !== 'function') {
      this.status = 'unsupported';
      this.errorMessage =
        'Web MIDI is not supported in this browser. Use Chrome, Edge, Brave, or Firefox over HTTPS for live Ableton streaming — or record and download .mid files here.';
      this.emit();
      return this.getSnapshot();
    }

    try {
      this.access = await navigator.requestMIDIAccess({ sysex: false });
      this.status = 'ready';
      this.errorMessage = undefined;
      this.syncSelectedOutput();
      this.access.onstatechange = () => {
        this.syncSelectedOutput();
        this.emit();
      };
    } catch (err) {
      this.status = 'denied';
      this.errorMessage =
        err instanceof Error
          ? err.message
          : 'MIDI permission was denied. Check browser site permissions and reload.';
    }

    this.emit();
    return this.getSnapshot();
  }

  subscribe(listener: (snapshot: WebMidiSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): WebMidiSnapshot {
    return {
      status: this.status,
      errorMessage: this.errorMessage,
      outputs: this.getOutputs(),
      selectedOutputId: this.selectedOutputId,
    };
  }

  selectOutput(id: string | null): void {
    this.selectedOutputId = id;
    this.lastSent.clear();
    this.emit();
  }

  /**
   * Sends a MIDI Control Change message (0xB0..0xBF, cc, value).
   * Deduplicates identical consecutive values unless `force` is true (e.g., MIDI Map pulse).
   */
  sendCC(channel: number, cc: number, value: number, force = false): boolean {
    if (!this.access || !this.selectedOutputId) return false;
    const output = this.access.outputs.get(this.selectedOutputId);
    if (!output || output.state !== 'connected') return false;

    const ch = Math.max(1, Math.min(16, Math.round(channel)));
    const ccNum = Math.max(0, Math.min(127, Math.round(cc)));
    const val = Math.max(0, Math.min(127, Math.round(value)));

    const key = `${ch}:${ccNum}`;
    if (!force && this.lastSent.get(key) === val) {
      return false;
    }

    const statusByte = 0xb0 | ((ch - 1) & 0x0f);
    output.send([statusByte, ccNum & 0x7f, val & 0x7f]);
    this.lastSent.set(key, val);
    return true;
  }

  private getOutputs(): MidiPortInfo[] {
    if (!this.access) return [];
    const list: MidiPortInfo[] = [];
    for (const port of this.access.outputs.values()) {
      list.push({
        id: port.id,
        name: port.name || `MIDI Out (${port.id})`,
        manufacturer: port.manufacturer || '',
        state: port.state,
      });
    }
    return list;
  }

  private syncSelectedOutput(): void {
    const outputs = this.getOutputs().filter((o) => o.state === 'connected');
    if (this.selectedOutputId && outputs.some((o) => o.id === this.selectedOutputId)) {
      return;
    }
    // Prefer common virtual MIDI buses used with Ableton Live (IAC Driver / loopMIDI / streamlivejam)
    const preferred = outputs.find((o) =>
      /iac|loopmidi|virtual|ableton|streamlivejam/i.test(o.name),
    );
    this.selectedOutputId = preferred?.id ?? outputs[0]?.id ?? null;
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }
}
