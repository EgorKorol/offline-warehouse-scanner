let lastMs = 0;
let seq = 0;

// Monotonic sub-millisecond counter ensures strict B-tree sort order during Promise.all bursts.
export function uuidv7(nowMs = Date.now()): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);

  if (nowMs <= lastMs) {
    seq = (seq + 1) & 0x0fff;
    if (seq === 0) lastMs += 1;
  } else {
    lastMs = nowMs;
    seq = (((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0)) & 0x0fff;
  }

  let ts = BigInt(lastMs);
  for (let i = 5; i >= 0; i--) {
    bytes[i] = Number(ts & 0xffn);
    ts >>= 8n;
  }

  bytes[6] = 0x70 | ((seq >> 8) & 0x0f);
  bytes[7] = seq & 0xff;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
