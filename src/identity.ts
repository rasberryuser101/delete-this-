export type Role = 'HOST' | 'PLAYER' | 'DISPLAY';
export type GuestRole = Exclude<Role, 'HOST'>;
export type DeviceIdentity = { id: string; publicKey: string; sign: (text: string) => Promise<string> };
// A LobbySession retains its identity during reconnection. New joins start fresh.
export function newGuestId(): string { return crypto.randomUUID(); }
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
const unhex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], s => parseInt(s, 16));
/** Keys remain in RAM. A reload requires host approval; a temporary reconnect does not. */
export async function makeIdentity(id: string): Promise<DeviceIdentity> {
  const keys = await crypto.subtle.generateKey({name:'ECDSA', namedCurve:'P-256'}, true, ['sign','verify']);
  return {id, publicKey:hex(await crypto.subtle.exportKey('raw', keys.publicKey)),
    sign: async text => hex(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'}, keys.privateKey, new TextEncoder().encode(text)))};
}
export async function verifyIdentity(key: string, signature: string, text: string): Promise<boolean> {
  if (!/^04[\da-f]{128}$/.test(key) || !/^[\da-f]{128}$/.test(signature)) return false;
  try { const publicKey = await crypto.subtle.importKey('raw', unhex(key), {name:'ECDSA',namedCurve:'P-256'}, false, ['verify']);
    return await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'}, publicKey, unhex(signature), new TextEncoder().encode(text));
  } catch { return false; }
}
export const NAME_KEY = 'delete-this-name-opt-in-v1';
const LIFETIME = 30 * 24 * 60 * 60 * 1000;
const legacy = ['delete-this-name','delete-this-player-id','delete-this-display-id'];
export function clearSettings() {
  try { for (const key of [...legacy, NAME_KEY]) localStorage.removeItem(key); } catch { /* Storage disabled */ }
}
export function rememberedName(): string {
  try {
    const raw = localStorage.getItem(NAME_KEY);
    if (!raw) return '';
    const entry = JSON.parse(raw);
    if (typeof entry?.name === 'string' && entry.name.length <= 30 &&
        Number.isFinite(entry.expires) && entry.expires > Date.now()) return entry.name;
  } catch { /* Ignore malformed or unavailable entries. */ }
  clearSettings();
  return '';
}
export function initialNameChoice(): { name: string; remember: false } {
  try { for (const key of legacy) localStorage.removeItem(key); } catch { /* optional */ }
  return { name: rememberedName(), remember: false };
}
export function saveName(name: string, remember: boolean): void {
  if (!remember || !name.trim()) return clearSettings();
  try {
    localStorage.setItem(NAME_KEY, JSON.stringify({name:name.trim().slice(0,30), expires:Date.now()+LIFETIME}));
  } catch { /* The game also works without storage. */ }
}
