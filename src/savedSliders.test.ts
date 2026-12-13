import { describe, expect, it } from 'vitest';
import { readSavedSliders } from './savedSliders';

const KEY = 'streamlivejam_host_sliders_v1';
const storage = (items: Record<string, string>) => ({
  getItem: (key: string) => items[key] ?? null,
});

describe('readSavedSliders', () => {
  it('falls back to the layout saved under the app name', () => {
    const saved = storage({ myapp_host_sliders_v1: 'old' });
    expect(readSavedSliders(saved, KEY, 'myapp')).toBe('old');
  });

  it('prefers the current key', () => {
    const saved = storage({ [KEY]: 'new', myapp_host_sliders_v1: 'old' });
    expect(readSavedSliders(saved, KEY, 'myapp')).toBe('new');
  });

  it('returns null when nothing is saved', () => {
    expect(readSavedSliders(storage({}), KEY, 'myapp')).toBeNull();
  });
});
