/** Must stay aligned with `src-tauri/src/settings.rs::is_valid_proxy_api_key`. */
export const PROXY_API_KEY_RE = /^(?:|[A-Za-z0-9._~+\/=\-]{8,128})$/;

/** Generate 192 bits of entropy without ever falling back to `Math.random`. */
export function generateProxyApiKey(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return `sk-kp-${hex}`;
}
