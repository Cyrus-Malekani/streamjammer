/**
 * The saved slider layout. Installs that set APP_NAME may hold one saved under
 * that name by an earlier version, so fall back to it until a new one exists.
 */
export function readSavedSliders(
  storage: Pick<Storage, 'getItem'>,
  key: string,
  appName: string,
): string | null {
  return storage.getItem(key) ?? storage.getItem(`${appName}_host_sliders_v1`);
}
