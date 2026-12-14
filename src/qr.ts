// A small QR code maker (byte mode, error correction level M, versions 1 to 10: up to 213 bytes), so the app needs
// no outside library to show a code for a phone to scan. Returns the modules, or an SVG picture of them.

// Per version: [total codewords, error correction codewords per block, [blocks, data codewords each], ...]
const SPEC: Record<number, { ec: number; groups: [number, number][] }> = {
  1: { ec: 10, groups: [[1, 16]] }, 2: { ec: 16, groups: [[1, 28]] }, 3: { ec: 26, groups: [[1, 44]] }, 4: { ec: 18, groups: [[2, 32]] },
  5: { ec: 24, groups: [[2, 43]] }, 6: { ec: 16, groups: [[4, 27]] }, 7: { ec: 18, groups: [[4, 31]] }, 8: { ec: 22, groups: [[2, 38], [2, 39]] },
  9: { ec: 22, groups: [[3, 36], [2, 37]] }, 10: { ec: 26, groups: [[4, 43], [1, 44]] },
};
const ALIGN: Record<number, number[]> = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };

// Arithmetic in GF(256) with the polynomial x^8 + x^4 + x^3 + x^2 + 1
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
const mul = (a: number, b: number) => a && b ? EXP[LOG[a] + LOG[b]] : 0;

/** The error correction codewords for one block of data. */
function reedSolomon(data: number[], n: number): number[] {
  let gen = [1];
  for (let i = 0; i < n; i++) { const next = new Array(gen.length + 1).fill(0); for (let j = 0; j < gen.length; j++) { next[j] ^= gen[j]; next[j + 1] ^= mul(gen[j], EXP[i]); } gen = next; }
  const rem = new Array(n).fill(0);
  for (const d of data) { const f = d ^ rem.shift()!; rem.push(0); for (let j = 0; j < n; j++) rem[j] ^= mul(gen[j + 1], f); }
  return rem;
}

/** 15-bit format information for level M and a mask, and 18-bit version information (versions 7 and up). */
function formatBits(mask: number): number { const data = (0b00 << 3) | mask; let r = data << 10; for (let i = 14; i >= 10; i--) if (r >> i & 1) r ^= 0x537 << (i - 10); return ((data << 10) | r) ^ 0x5412; }
function versionBits(v: number): number { let r = v << 12; for (let i = 17; i >= 12; i--) if (r >> i & 1) r ^= 0x1f25 << (i - 12); return (v << 12) | r; }

const MASKS: ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (_r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => (r * c) % 2 + (r * c) % 3 === 0,
  (r, c) => ((r * c) % 2 + (r * c) % 3) % 2 === 0, (r, c) => ((r + c) % 2 + (r * c) % 3) % 2 === 0,
];

/** How bad a finished symbol looks to a scanner (the standard's four penalty rules). Lower is better. */
function penalty(m: boolean[][]): number {
  const n = m.length; let p = 0, dark = 0;
  for (let a = 0; a < n; a++) for (const line of [m[a], m.map(row => row[a])]) {
    let run = 1;
    for (let i = 1; i <= n; i++) { if (i < n && line[i] === line[i - 1]) run++; else { if (run >= 5) p += run - 2; run = 1; } }
    for (let i = 0; i + 10 < n; i++) {
      const s = line.slice(i, i + 11).map(x => x ? '1' : '0').join('');
      if (s === '10111010000' || s === '00001011101') p += 40;
    }
  }
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) { if (m[r][c]) dark++; if (r + 1 < n && c + 1 < n && m[r][c] === m[r][c + 1] && m[r][c] === m[r + 1][c] && m[r][c] === m[r + 1][c + 1]) p += 3; }
  return p + Math.floor(Math.abs(dark * 100 / (n * n) - 50) / 5) * 10;
}

/** The modules of a QR code for the text: true is dark. Throws when the text is longer than 213 bytes. */
export function qrMatrix(text: string): boolean[][] {
  const bytes = [...Buffer.from(text, 'utf8')];
  let v = 0;
  for (let k = 1; k <= 10; k++) { const cap = SPEC[k].groups.reduce((s, [b, d]) => s + b * d, 0), need = Math.ceil((4 + (k < 10 ? 8 : 16) + bytes.length * 8) / 8); if (need <= cap) { v = k; break; } }
  if (!v) throw new Error('too long for a QR code here (213 bytes at most)');
  const spec = SPEC[v], capacity = spec.groups.reduce((s, [b, d]) => s + b * d, 0);
  // the data: mode, length, bytes, terminator, padding
  const bits: number[] = []; const put = (val: number, len: number) => { for (let i = len - 1; i >= 0; i--) bits.push(val >> i & 1); };
  put(0b0100, 4); put(bytes.length, v < 10 ? 8 : 16); for (const b of bytes) put(b, 8);
  put(0, Math.min(4, capacity * 8 - bits.length)); while (bits.length % 8) bits.push(0);
  const data: number[] = []; for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let i = 0; data.length < capacity; i++) data.push(i % 2 ? 0x11 : 0xec);
  // blocks with their error correction, interleaved
  const blocks: number[][] = [], ecs: number[][] = []; let at = 0;
  for (const [count, size] of spec.groups) for (let i = 0; i < count; i++) { const b = data.slice(at, at + size); at += size; blocks.push(b); ecs.push(reedSolomon(b, spec.ec)); }
  const stream: number[] = [];
  for (let i = 0; i < Math.max(...blocks.map(b => b.length)); i++) for (const b of blocks) if (i < b.length) stream.push(b[i]);
  for (let i = 0; i < spec.ec; i++) for (const e of ecs) stream.push(e[i]);

  const n = 17 + 4 * v, mod: boolean[][] = Array.from({ length: n }, () => new Array(n).fill(false)), fixed: boolean[][] = Array.from({ length: n }, () => new Array(n).fill(false));
  const set = (r: number, c: number, dark: boolean) => { if (r >= 0 && r < n && c >= 0 && c < n) { mod[r][c] = dark; fixed[r][c] = true; } };
  for (const [fr, fc] of [[0, 0], [0, n - 7], [n - 7, 0]]) for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {       // the three finder patterns and their quiet edge
    const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3)); set(fr + r, fc + c, r >= 0 && r <= 6 && c >= 0 && c <= 6 && ring !== 2);
  }
  for (let i = 8; i < n - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }                                           // timing
  const al = ALIGN[v];
    const last = al[al.length - 1];
  for (const r of al) for (const c of al) { if ((r === 6 && c === 6) || (r === 6 && c === last) || (r === last && c === 6)) continue;   // not where the finder patterns are
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1); }
  set(n - 8, 8, true);                                                                                                            // the module that is always dark
  for (let i = 0; i < 9; i++) { if (!fixed[8][i]) set(8, i, false); if (!fixed[i][8]) set(i, 8, false); }                         // room for the format information
  for (let i = 0; i < 8; i++) { set(8, n - 1 - i, false); if (i < 7) set(n - 1 - i, 8, false); }
  if (v >= 7) { const vb = versionBits(v); for (let i = 0; i < 18; i++) { const d = !!(vb >> i & 1), a = Math.floor(i / 3), b = n - 11 + i % 3; set(a, b, d); set(b, a, d); } }

  // the data, zig-zag from the bottom right, two columns at a time
  const cells: [number, number][] = [];
  for (let c = n - 1, up = true; c > 0; c -= 2, up = !up) { if (c === 6) c--; for (let i = 0; i < n; i++) { const r = up ? n - 1 - i : i; for (const cc of [c, c - 1]) if (!fixed[r][cc]) cells.push([r, cc]); } }
  const dataBits: number[] = []; for (const b of stream) for (let i = 7; i >= 0; i--) dataBits.push(b >> i & 1);

  let best: boolean[][] | undefined, bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const m = mod.map(row => row.slice());
    cells.forEach(([r, c], i) => { m[r][c] = !!(dataBits[i] ?? 0) !== MASKS[mask](r, c); });
    const f = formatBits(mask);
    for (let i = 0; i < 15; i++) {
      const d = !!(f >> (14 - i) & 1);
      // first copy: around the top-left finder; second copy: split between the other two
      if (i < 6) m[8][i] = d; else if (i === 6) m[8][7] = d; else if (i === 7) m[8][8] = d; else if (i === 8) m[7][8] = d; else m[14 - i][8] = d;
      if (i < 7) m[n - 1 - i][8] = d; else m[8][n - 15 + i] = d;
    }
    const score = penalty(m); if (score < bestScore) { bestScore = score; best = m; }
  }
  return best!;
}

/** The code as an SVG picture, with the quiet margin a scanner needs. */
export function qrSvg(text: string, opts: { dark?: string; light?: string } = {}): string {
  const m = qrMatrix(text), n = m.length, q = 4, size = n + 2 * q; let path = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (m[r][c]) path += `M${c + q} ${r + q}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${size}" height="${size}" fill="${opts.light ?? '#ffffff'}"/><path d="${path}" fill="${opts.dark ?? '#000000'}"/></svg>`;
}
