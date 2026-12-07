const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

/** Short random id, e.g. "k3x9q2mf". Unique enough within one project. */
export function newId(length = 8): string {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  let id = '';
  for (const b of bytes) id += ALPHABET[b % ALPHABET.length];
  return id;
}

export function isValidId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id);
}
