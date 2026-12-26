// A missing key (null) may be initialized. A denied read (undefined) must
// never authorize overwriting history, even on later route changes.
export function readPreference(key: string): string | null | undefined {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return undefined;
  }
}

export function writePreference(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Browser storage is optional. The current page still uses its in-memory state.
  }
}
