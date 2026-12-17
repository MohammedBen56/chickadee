// A small ZIP reader, enough for EPUBs. It reads the central directory once, then
// inflates single entries on demand with the browser's own DecompressionStream, so
// there is no library and no worker (an extension page's CSP blocks the blob:
// workers that zip libraries start).
const utf8 = new TextDecoder();

export function openZip(buffer) {
  const u8 = new Uint8Array(buffer);
  const dv = new DataView(buffer);
  if (u8.length < 22) throw new Error('the file is too small to be a zip archive');

  // End of central directory: the last 22 bytes, unless a comment (≤ 64 KB) follows it
  let eocd = -1;
  for (let i = u8.length - 22, stop = Math.max(0, i - 65535); i >= stop; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip archive');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  if (count === 0xffff || p === 0xffffffff) throw new Error('ZIP64 archives are not supported');

  const entries = new Map(), lower = new Map();
  for (let n = 0; n < count; n++) {
    if (p + 46 > u8.length || dv.getUint32(p, true) !== 0x02014b50) throw new Error('damaged zip directory');
    const nameLen = dv.getUint16(p + 28, true);
    const e = {
      name: utf8.decode(u8.subarray(p + 46, p + 46 + nameLen)),
      flags: dv.getUint16(p + 8, true),
      method: dv.getUint16(p + 10, true),
      csize: dv.getUint32(p + 20, true),
      local: dv.getUint32(p + 42, true)
    };
    entries.set(e.name, e);
    if (!lower.has(e.name.toLowerCase())) lower.set(e.name.toLowerCase(), e);
    p += 46 + nameLen + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
  }

  // Exact name first; books made by hand sometimes get the case of a link wrong.
  const find = (name) => entries.get(name) || lower.get(String(name).toLowerCase()) || null;

  async function bytes(name) {
    const e = find(name);
    if (!e) return null;
    if (e.flags & 1) throw new Error(e.name + ' is encrypted');
    const l = e.local;
    if (dv.getUint32(l, true) !== 0x04034b50) throw new Error('damaged zip entry ' + e.name);
    const start = l + 30 + dv.getUint16(l + 26, true) + dv.getUint16(l + 28, true);
    const raw = u8.subarray(start, start + e.csize);
    if (e.method === 0) return raw;
    if (e.method !== 8) throw new Error('unsupported compression in ' + e.name);
    const out = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(out).arrayBuffer());
  }

  return { has: (name) => !!find(name), names: () => [...entries.keys()], bytes };
}
