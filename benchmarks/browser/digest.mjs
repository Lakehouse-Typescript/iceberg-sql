export async function resultDigest(value) {
  const json = JSON.stringify(value, (key, item) =>
    typeof item === 'bigint' ? { bigint: String(item) } : item);
  const bytes = new TextEncoder().encode(json);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0')).join('');
}
