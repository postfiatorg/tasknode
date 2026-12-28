// The browser's localStorage for tests: strings only, enumerable like the real one.
export function memoryStorage(rows = new Map()) {
  return { rows, get length() { return rows.size; }, key: i => [...rows.keys()][i] ?? null,
    setItem: (key, value) => { rows.set(key, String(value)); }, getItem: key => rows.get(key) ?? null, removeItem: key => { rows.delete(key); } };
}
export const installStorage = () => (globalThis.localStorage = memoryStorage());
