// Every request goes through here. A result always has `ok`; a failure has a `reason`
// fit to show and, when the server could not be reached at all, `offline: true`.
async function request(path, body) {
  try {
    return await fetch(path, body === undefined ? undefined
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch { return null; }
}
const OFFLINE = { ok: false, offline: true, reason: 'The server cannot be reached.' };

export async function get(path) {
  const res = await request(path);
  return res ? { status: res.status, ...await res.json().catch(() => OFFLINE) } : OFFLINE;
}
export async function post(path, body) {
  const res = await request(path, body);
  if (!res) return OFFLINE;
  const out = await res.json().catch(() => (res.status >= 502 && res.status <= 504 ? OFFLINE : { ok: false, reason: 'The server gave an unexpected answer.' }));
  return { status: res.status, ...out };
}

/** Ask for a file. Returns { ok, blob, name } or a refusal. */
export async function postForFile(path, body) {
  const res = await request(path, body);
  if (!res) return OFFLINE;
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || type.startsWith('application/json')) return res.json().catch(() => ({ ok: false, reason: 'The server gave an unexpected answer.' }));
  const cd = res.headers.get('content-disposition') ?? '';
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
  return { ok: true, blob: await res.blob(), name: star ? decodeURIComponent(star[1]) : 'chart' };
}

export function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

export async function toBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
