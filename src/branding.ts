// A customer's own name and logo, shown in the page header and printed on PDF reports.
import { inflateSync, deflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';

export interface Branding { name?: string; logo?: { type: 'png' | 'jpeg'; width: number; height: number; base64: string } }
/** A picture in the form a PDF holds it. */
export interface PdfImage { width: number; height: number; filter: 'DCTDecode' | 'FlateDecode'; colors: 1 | 3; data: Buffer; /** Transparency, one byte per pixel, deflated. */ alpha?: Buffer }

const MAX_BYTES = 300_000, MAX_SIDE = 2000;

function jpegSize(b: Buffer): { width: number; height: number; colors: number } {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) throw new HttpError(400, 'the JPEG file is damaged');
    const m = b[i + 1], len = b.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7), colors: b[i + 9] };
    i += 2 + len;
  }
  throw new HttpError(400, 'the JPEG file is damaged');
}
/** Read a PNG into plain RGB (or grey) pixels plus transparency. Ordinary 8-bit PNGs only; interlaced and 16-bit files are refused. */
function decodePng(b: Buffer): { width: number; height: number; colors: 1 | 3; pixels: Buffer; alpha?: Buffer } {
  let i = 8, width = 0, height = 0, depth = 0, ctype = 0, interlace = 0, palette: Buffer | undefined, trns: Buffer | undefined; const idat: Buffer[] = [];
  while (i + 8 <= b.length) {
    const len = b.readUInt32BE(i), type = b.toString('latin1', i + 4, i + 8), data = b.subarray(i + 8, i + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; interlace = data[12]; }
    else if (type === 'PLTE') palette = data; else if (type === 'tRNS') trns = data; else if (type === 'IDAT') idat.push(data); else if (type === 'IEND') break;
    i += 12 + len;
  }
  if (!width || !height || !idat.length) throw new HttpError(400, 'the PNG file is damaged');
  const packed = depth < 8 && [1, 2, 4].includes(depth) && (ctype === 0 || ctype === 3);   // few-colour logos are often stored with 1, 2 or 4 bits per pixel
  if ((depth !== 8 && !packed) || interlace || ![0, 2, 3, 4, 6].includes(ctype)) throw new HttpError(400, 'this kind of PNG is not supported (16-bit colour or interlaced). Save the logo as a standard PNG or as a JPEG.');
  const ch = [1, 0, 3, 1, 2, 0, 4][ctype], stride = packed ? Math.ceil(width * depth / 8) : width * ch;
  let raw: Buffer; try { raw = inflateSync(Buffer.concat(idat)); } catch { throw new HttpError(400, 'the PNG file is damaged'); }
  if (raw.length < (stride + 1) * height) throw new HttpError(400, 'the PNG file is damaged');
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {                                   // undo the per-row filters
    const f = raw[y * (stride + 1)], row = y * stride, src = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? px[row + x - ch] : 0, up = y ? px[row - stride + x] : 0, c = x >= ch && y ? px[row - stride + x - ch] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += up; else if (f === 3) v += (a + up) >> 1;
      else if (f === 4) { const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c; }
      else if (f !== 0) throw new HttpError(400, 'the PNG file is damaged');
      px[row + x] = v & 255;
    }
  }
  let one = px;                                                       // one byte per sample from here on
  if (packed) {
    one = Buffer.alloc(width * height); const max = (1 << depth) - 1;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const bit = x * depth, v = (px[y * stride + (bit >> 3)] >> (8 - depth - (bit & 7))) & max;
      one[y * width + x] = ctype === 0 ? Math.round(v * 255 / max) : v;
    }
  }
  const n = width * height, grey = ctype === 0 || ctype === 4, colors = grey ? 1 : 3, pixels = Buffer.alloc(n * colors);
  let alpha: Buffer | undefined = ctype === 4 || ctype === 6 || (ctype === 3 && trns) ? Buffer.alloc(n, 255) : undefined;
  for (let p = 0; p < n; p++) {
    if (ctype === 3) { const k = one[p]; if (!palette || k * 3 + 2 >= palette.length) throw new HttpError(400, 'the PNG file is damaged'); palette.copy(pixels, p * 3, k * 3, k * 3 + 3); if (alpha && trns && k < trns.length) alpha[p] = trns[k]; }
    else { one.copy(pixels, p * colors, p * ch, p * ch + colors); if (alpha) alpha[p] = one[p * ch + colors]; }
  }
  if (alpha && alpha.every(v => v === 255)) alpha = undefined;
  return { width, height, colors, pixels, alpha };
}

/** Check an uploaded logo (base64, PNG or JPEG) and return it in the form it is stored. */
export function readLogo(base64: unknown): NonNullable<Branding['logo']> {
  if (typeof base64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new HttpError(400, 'the logo must be a PNG or JPEG file');
  const b = Buffer.from(base64, 'base64');
  if (b.length > MAX_BYTES) throw new HttpError(413, `the logo file is too large (${Math.round(b.length / 1024)} KB). 300 KB at most.`);
  const png = b.length > 24 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a, jpeg = b.length > 10 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (!png && !jpeg) throw new HttpError(400, 'the logo must be a PNG or JPEG file');
  const size = png ? decodePng(b) : jpegSize(b);                        // decoding now means a file that cannot be printed is refused at upload, not when a report runs
  if (jpeg && size.colors !== 1 && size.colors !== 3) throw new HttpError(400, 'this JPEG uses CMYK colour, which is not supported. Save the logo as RGB.');
  if (size.width < 16 || size.height < 16 || size.width > MAX_SIDE || size.height > MAX_SIDE) throw new HttpError(400, `the logo is ${size.width} x ${size.height} pixels. It must be between 16 and ${MAX_SIDE} pixels on each side.`);
  return { type: png ? 'png' : 'jpeg', width: size.width, height: size.height, base64: b.toString('base64') };
}

export function getBranding(store: Store, tenant: string): Branding { const raw = store.getSetting(tenant, 'branding'); return raw ? JSON.parse(raw) : {}; }
/** `logo`: base64 of a new file, null to remove it, undefined to leave it. */
export function setBranding(store: Store, tenant: string, input: { name?: unknown; logo?: unknown }, actor = 'system'): Branding {
  const cur = getBranding(store, tenant), next: Branding = { ...cur };
  if (input.name !== undefined) { if (typeof input.name !== 'string') throw new HttpError(400, 'the company name must be text'); next.name = input.name.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80) || undefined; }
  if (input.logo === null) delete next.logo; else if (input.logo !== undefined) next.logo = readLogo(input.logo);
  store.setSetting(tenant, 'branding', JSON.stringify(next));
  store.audit(tenant, actor, 'branding.update', { name: next.name, logo: next.logo ? `${next.logo.type} ${next.logo.width}x${next.logo.height}` : 'none' });
  return next;
}

const cache = new Map<string, PdfImage>();
/** The logo ready for a PDF, or nothing when there is none. */
export function pdfLogo(b: Branding): PdfImage | undefined {
  const l = b.logo; if (!l) return undefined;
  const key = l.base64.length + ':' + l.base64.slice(0, 64) + l.base64.slice(-64), hit = cache.get(key); if (hit) return hit;
  const raw = Buffer.from(l.base64, 'base64'); let img: PdfImage;
  if (l.type === 'jpeg') { const s = jpegSize(raw); img = { width: s.width, height: s.height, filter: 'DCTDecode', colors: s.colors === 1 ? 1 : 3, data: raw }; }
  else { const d = decodePng(raw); img = { width: d.width, height: d.height, filter: 'FlateDecode', colors: d.colors, data: deflateSync(d.pixels), alpha: d.alpha && deflateSync(d.alpha) }; }
  if (cache.size > 50) cache.clear();
  cache.set(key, img); return img;
}

/** The product name, on every screen, email and report. The customer's own name and logo (above) sit beside it, never in its place. */
export const PRODUCT = 'Access Register';
let product: PdfImage | undefined | null = null;
/** The product's logo for a PDF: printed when the customer has not set a logo of their own. */
export function productPdfLogo(): PdfImage | undefined {
  if (product !== null) return product;
  try { const d = decodePng(readFileSync(new URL('../ui/brand/logo-print.png', import.meta.url))); product = { width: d.width, height: d.height, filter: 'FlateDecode', colors: d.colors, data: deflateSync(d.pixels), alpha: d.alpha && deflateSync(d.alpha) }; }
  catch { product = undefined; }                                       // a missing file must not stop a report
  return product;
}
