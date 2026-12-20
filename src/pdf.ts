// A small PDF writer for table reports: A4 landscape, built-in Helvetica, wrapped cells, repeated header, page numbers.
// No dependencies. Text is limited to the Western (Windows-1252) character set; other characters print as "?".
import { deflateSync } from 'node:zlib';
import type { PdfImage } from './branding.ts';

export interface PdfTable {
  title: string;
  /** Lines under the title: period, filters, time zone. */
  subtitle?: string[];
  columns: string[];
  rows: string[][];
  /** Left side of the footer on every page. */
  footer?: string;
  /** Printed at the top right of the first page. */
  logo?: PdfImage;
  /** The customer's name, printed above the title. */
  org?: string; /** Headings printed across the table: `sections[i]` goes above row i. */ sections?: Record<number, string> }

// Helvetica advance widths for characters 32..126 (units of 1/1000 of the font size)
const W = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
  667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333,
  556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
// Unicode characters that live in the 0x80..0x9F block of Windows-1252
const CP1252: Record<number, number> = { 0x20ac: 0x80, 0x201a: 0x82, 0x192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x2c6: 0x88, 0x2030: 0x89, 0x160: 0x8a, 0x2039: 0x8b, 0x152: 0x8c,
  0x17d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x2dc: 0x98, 0x2122: 0x99, 0x161: 0x9a, 0x203a: 0x9b, 0x153: 0x9c, 0x17e: 0x9e, 0x178: 0x9f };

/** One byte per character in Windows-1252; anything outside it becomes "?". Control characters become spaces. */
function bytes(s: string): number[] {
  const out: number[] = [];
  for (const ch of s.normalize('NFC')) {
    const c = ch.codePointAt(0)!;
    if (c < 32 || c === 127) out.push(32);
    else if (c < 127 || (c >= 0xa0 && c <= 0xff)) out.push(c);
    else out.push(CP1252[c] ?? 63);
  }
  return out;
}
const widthOf = (b: number[], size: number, bold: boolean) => b.reduce((n, c) => n + (c >= 32 && c <= 126 ? W[c - 32] : 556), 0) * size / 1000 * (bold ? 1.07 : 1);
const hex = (b: number[]) => '<' + b.map(c => c.toString(16).padStart(2, '0')).join('') + '>';

/** Break text into lines no wider than `max` points; long words are split. At most `maxLines`, the last ending in "..." when cut. */
function wrap(text: string, max: number, size: number, bold: boolean, maxLines: number): number[][] {
  const lines: number[][] = []; let cur: number[] = [];
  const push = () => { lines.push(cur); cur = []; };
  for (const word of text.split(/\s+/).filter(Boolean)) {
    let w = bytes(word);
    while (widthOf(w, size, bold) > max) {                       // a word wider than the column: split it
      if (cur.length) push();
      let n = w.length; while (n > 1 && widthOf(w.slice(0, n), size, bold) > max) n--;
      lines.push(w.slice(0, n)); w = w.slice(n);
    }
    const joined = cur.length ? [...cur, 32, ...w] : w;
    if (widthOf(joined, size, bold) <= max) cur = joined; else { push(); cur = w; }
  }
  if (cur.length || !lines.length) push();
  if (lines.length > maxLines) {
    const last = lines[maxLines - 1], dots = [46, 46, 46];
    while (last.length && widthOf([...last, ...dots], size, bold) > max) last.pop();
    lines.length = maxLines; lines[maxLines - 1] = [...last, ...dots];
  }
  return lines;
}

export function tablePdf(t: PdfTable): Buffer {
  const PW = 842, PH = 595, M = 28, avail = PW - 2 * M, n = Math.max(t.columns.length, 1);
  const size = n > 14 ? 6 : n > 10 ? 7 : 8, lead = size + 2.5, pad = 3;
  // column widths: as wide as the content wants (within limits), then scaled to fill the page width exactly
  // `least` keeps short values (a time, a direction) and single words on one line where the page allows it.
  const wordW = (v: string, bold: boolean) => v.length <= 18 ? widthOf(bytes(v), size, bold) : Math.max(0, ...v.split(/\s+/).map(w => widthOf(bytes(w), size, bold)));
  const sample = t.rows.slice(0, 300);
  const want = t.columns.map((c, i) => Math.min(Math.max(widthOf(bytes(c), size, true), 22, ...sample.map(r => widthOf(bytes(r[i] ?? ''), size, false))), 230) + 2 * pad);
  const least = t.columns.map((c, i) => Math.min(Math.max(22, ...c.split(/\s+/).map(w => widthOf(bytes(w), size, true)), ...sample.map(r => wordW(r[i] ?? '', false))), 110, want[i] - 2 * pad) + 2 * pad);
  const sumW = want.reduce((a, b) => a + b, 0), sumL = least.reduce((a, b) => a + b, 0);
  const widths = sumW <= avail ? want.map(w => w * avail / sumW)
    : sumL >= avail ? least.map(w => w * avail / sumL)
    : want.map((w, i) => least[i] + (w - least[i]) * (avail - sumL) / (sumW - sumL));
  const header = t.columns.map((c, i) => wrap(c, widths[i] - 2 * pad, size, true, 3));
  const headH = Math.max(...header.map(l => l.length), 1) * lead + 2 * pad;

  const pages: string[][] = []; let ops: string[] = [], y = 0;
  const text = (b: number[], x: number, yy: number, sz: number, bold: boolean, grey = 0) => ops.push(`BT /${bold ? 'F2' : 'F1'} ${sz} Tf ${grey} g ${x.toFixed(2)} ${yy.toFixed(2)} Td ${hex(b)} Tj ET`);
  const rect = (x: number, yy: number, w: number, hh: number, grey: number) => ops.push(`${grey} g ${x.toFixed(2)} ${yy.toFixed(2)} ${w.toFixed(2)} ${hh.toFixed(2)} re f`);
  const drawHeader = () => {
    rect(M, y - headH, avail, headH, 0.86);
    let x = M; header.forEach((lines, i) => { lines.forEach((l, k) => text(l, x + pad, y - pad - size - k * lead + 1, size, true)); x += widths[i]; });
    y -= headH;
  };
  const newPage = (first: boolean) => {
    ops = []; pages.push(ops); y = PH - M;
    if (first) {
      const top = y;
      if (t.logo) {                                                     // top right, at most 150 x 36 points, keeping its shape
        const k = Math.min(150 / t.logo.width, 36 / t.logo.height), w = t.logo.width * k, hh = t.logo.height * k;
        ops.push(`q ${w.toFixed(2)} 0 0 ${hh.toFixed(2)} ${(PW - M - w).toFixed(2)} ${(top - hh).toFixed(2)} cm /Im1 Do Q`);
      }
      if (t.org) { text(bytes(t.org).slice(0, 80), M, y - 9, 9, false, 0.35); y -= 13; }
      text(bytes(t.title).slice(0, 110), M, y - 14, 14, true); y -= 20;
      for (const line of t.subtitle ?? []) for (const l of wrap(line, avail, 8, false, 3)) { text(l, M, y - 8, 8, false, 0.35); y -= 11; }
      y -= 6;
      if (t.logo) y = Math.min(y, top - 36 - 8);                        // never let the table run into the logo
    }
    drawHeader();
  };
  newPage(true);
  const bottom = M + 14;                                           // room for the footer
  t.rows.forEach((r, ri) => {
    const cells = t.columns.map((_, i) => wrap(r[i] ?? '', widths[i] - 2 * pad, size, false, 4));
    const hgt = Math.max(...cells.map(l => l.length), 1) * lead + 2 * pad - 1;
    const sec = t.sections?.[ri], secH = sec ? size + 1 + 2 * pad + 4 : 0;               // a heading for the part of the business the next rows belong to
    if (y - hgt - secH < bottom) newPage(false);                              // a heading is never left alone at the foot of a page
    if (sec) { y -= 4; rect(M, y - (secH - 4), avail, secH - 4, 0.78); text(wrap(sec, avail - 2 * pad, size + 1, true, 1)[0] ?? [], M + pad, y - pad - size, size + 1, true); y -= secH - 4; }
    if (ri % 2 === 1) rect(M, y - hgt, avail, hgt, 0.955);
    let x = M; cells.forEach((lines, i) => { lines.forEach((l, k) => text(l, x + pad, y - pad - size - k * lead + 1.5, size, false)); x += widths[i]; });
    y -= hgt;
  });
  if (!t.rows.length) text(bytes('Nothing to show.'), M + pad, y - 14, 9, false, 0.35);
  ops.push(`0.6 G 0.5 w ${M} ${y.toFixed(2)} m ${PW - M} ${y.toFixed(2)} l S`);
  pages.forEach((p, i) => {                                         // footers, now that the page count is known
    ops = p;
    if (t.footer) text(bytes(t.footer).slice(0, 150), M, M - 6, 7, false, 0.4);
    const label = bytes(`Page ${i + 1} of ${pages.length}`); text(label, PW - M - widthOf(label, 7, false), M - 6, 7, false, 0.4);
  });

  // ---- file structure
  const objs: Buffer[] = [];                                        // object k is objs[k-1]
  const add = (body: string | Buffer) => { objs.push(Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1')); return objs.length; };
  const font = (name: string) => add(`<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`);
  add(''); add('');                                                 // 1 catalog, 2 page tree (filled in below)
  const f1 = font('Helvetica'), f2 = font('Helvetica-Bold'), kids: number[] = [];
  const stream = (dict: string, data: Buffer) => add(Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1')]));
  let xobj = '';
  if (t.logo) {
    const l = t.logo, mask = l.alpha ? stream(`/Type /XObject /Subtype /Image /Width ${l.width} /Height ${l.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`, l.alpha) : 0;
    const im = stream(`/Type /XObject /Subtype /Image /Width ${l.width} /Height ${l.height} /ColorSpace /${l.colors === 1 ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8 /Filter /${l.filter}${mask ? ` /SMask ${mask} 0 R` : ''}`, l.data);
    xobj = ` /XObject << /Im1 ${im} 0 R >>`;
  }
  for (const p of pages) {
    const z = deflateSync(Buffer.from(p.join('\n'), 'latin1'));
    const c = add(Buffer.concat([Buffer.from(`<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), z, Buffer.from('\nendstream', 'latin1')]));
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >>${xobj} >> /Contents ${c} 0 R >>`));
  }
  objs[0] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1');
  objs[1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map(k => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`, 'latin1');
  const info = add(`<< /Title ${hex(bytes(t.title).slice(0, 110))} /Producer ${hex(bytes('TracRegisterOne'))} >>`);
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')], offs: number[] = []; let pos = parts[0].length;
  objs.forEach((o, i) => { const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), o, Buffer.from('\nendobj\n', 'latin1')]); offs.push(pos); pos += b.length; parts.push(b); });
  parts.push(Buffer.from(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${pos}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}
