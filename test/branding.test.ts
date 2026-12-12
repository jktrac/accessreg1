import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { inflateSync } from 'node:zlib';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService, runReport, reportPdf } from '../src/reports.ts';
import { readLogo, pdfLogo, setBranding, getBranding } from '../src/branding.ts';
import { tablePdf } from '../src/pdf.ts';
import { createApi } from '../src/api/server.ts';

const T = 't', fx = (f: string) => readFileSync(new URL('./fixtures/' + f, import.meta.url)).toString('base64');
/** Every cross-reference entry must point at the object it names. */
function xrefOk(pdf: Buffer): boolean {
  const raw = pdf.toString('latin1'), at = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(raw)?.[1]);
  if (!raw.startsWith('%PDF-1.4') || raw.slice(at, at + 4) !== 'xref') return false;
  const offs = [...raw.slice(at).matchAll(/(\d{10}) 00000 n /g)].map(m => Number(m[1]));
  return offs.length > 0 && offs.every((o, i) => raw.slice(o, o + `${i + 1} 0 obj`.length) === `${i + 1} 0 obj`);
}

test('logo files: common PNG and JPEG forms are read; files that could not be printed are refused at upload', () => {
  const rgba = readLogo(fx('logo-rgba.png')); assert.deepEqual([rgba.type, rgba.width, rgba.height], ['png', 240, 80]);
  const a = pdfLogo({ logo: rgba })!; assert.deepEqual([a.filter, a.colors, !!a.alpha], ['FlateDecode', 3, true]);
  const px = inflateSync(a.data), al = inflateSync(a.alpha!); assert.deepEqual([px.length, al.length], [240 * 80 * 3, 240 * 80]);
  assert.deepEqual([[...px.subarray((40 * 240 + 10) * 3, (40 * 240 + 10) * 3 + 3)], al[40 * 240 + 10], al[0]], [[20, 90, 200], 255, 0], 'a pixel of the blue block, opaque; the corner, transparent');
  const pal = pdfLogo({ logo: readLogo(fx('logo-pal.png')) })!;                       // 16 colours, 4 bits per pixel
  assert.deepEqual([pal.colors, inflateSync(pal.data).length], [3, 240 * 80 * 3]);
  const blue = [...inflateSync(pal.data).subarray((40 * 240 + 10) * 3, (40 * 240 + 10) * 3 + 3)]; assert.ok(blue[2] > 150 && blue[0] < 80, 'the same pixel is blue here too: ' + blue);
  const jpg = readLogo(fx('logo.jpg')), j = pdfLogo({ logo: jpg })!; assert.deepEqual([jpg.type, jpg.width, jpg.height, j.filter, j.colors, j.alpha], ['jpeg', 240, 80, 'DCTDecode', 3, undefined]);
  assert.equal(pdfLogo({}), undefined);
  assert.throws(() => readLogo(fx('logo-16bit.png')), /16-bit colour or interlaced/);
  assert.throws(() => readLogo(fx('logo-cmyk.jpg')), /CMYK/);
  assert.throws(() => readLogo(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')), /PNG or JPEG/);
  assert.throws(() => readLogo('not base64!'), /PNG or JPEG/); assert.throws(() => readLogo(undefined), /PNG or JPEG/);
  assert.throws(() => readLogo(Buffer.concat([Buffer.from(fx('logo.jpg'), 'base64'), Buffer.alloc(300_000)]).toString('base64')), (e: any) => e.status === 413 && /300 KB/.test(e.message));
  assert.throws(() => readLogo(Buffer.from(fx('logo-rgba.png'), 'base64').subarray(0, 200).toString('base64')), /damaged/);
});

test('branding: the name and logo are printed on PDF reports and served to the page header; only an admin sets them', async t => {
  const store = new Store(), svc = new AccessService(store, { async driverFor() { throw new Error('none'); } } as any, [1]), reports = new ReportService(store), auth = new AuthService(store);
  svc.savePerson(T, { firstName: 'Ann', lastName: 'Test' });
  const plain = reportPdf(store, T, runReport({ store, reports }, T, 'masterfile'));
  assert.ok(xrefOk(plain) && plain.includes('/Subtype /Image') && plain.includes('/Width 520') && plain.includes('/Producer'), 'no client logo: the Access Register logo is printed instead');
  setBranding(store, T, { name: '  Trac-Tech Access Systems ', logo: fx('logo-rgba.png') }, 'adm');
  assert.deepEqual([getBranding(store, T).name, getBranding(store, T).logo?.width], ['Trac-Tech Access Systems', 240]);
  const pdf = reportPdf(store, T, runReport({ store, reports }, T, 'masterfile')), raw = pdf.toString('latin1');
  assert.ok(xrefOk(pdf), 'still a valid file with the logo in it');
  assert.ok(/\/Subtype \/Image \/Width 240 \/Height 80 \/ColorSpace \/DeviceRGB [^>]*\/SMask \d+ 0 R/.test(raw) && raw.includes('/XObject << /Im1') && (raw.match(/\/Subtype \/Image/g) ?? []).length === 2, 'the picture and its transparency');
  const ops = inflateSync(pdf.subarray(raw.indexOf('stream\n', raw.indexOf('/Filter /FlateDecode >>\nstream')) + 7)).toString('latin1');
  assert.ok(ops.includes('/Im1 Do') && ops.includes(Buffer.from('Trac-Tech Access Systems', 'latin1').toString('hex')), 'drawn on the page, with the company name');
  const two = tablePdf({ title: 'Long', columns: ['A'], rows: Array.from({ length: 120 }, (_, i) => [String(i)]), logo: pdfLogo(getBranding(store, T)) });
  assert.ok(xrefOk(two) && (two.toString('latin1').match(/\/Subtype \/Image/g) ?? []).length === 2, 'stored once however many pages');
  setBranding(store, T, { logo: fx('logo.jpg') }); assert.ok(xrefOk(reportPdf(store, T, runReport({ store, reports }, T, 'masterfile'))) && getBranding(store, T).name === 'Trac-Tech Access Systems', 'a new logo leaves the name alone');
  assert.throws(() => setBranding(store, T, { logo: fx('logo-cmyk.jpg') }), /CMYK/); assert.equal(getBranding(store, T).logo?.type, 'jpeg', 'a refused file changes nothing');
  assert.throws(() => setBranding(store, T, { name: 5 as any }), /must be text/);

  await auth.createAdmin(T, 'boss', 'Correct-Horse-Battery-9', 'admin'); await auth.createAdmin(T, 'oper', 'Correct-Horse-Battery-9', 'operator');
  const server = createApi(svc, { auth, reports }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: 'Correct-Horse-Battery-9' }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const boss = await login('boss'), oper = await login('oper');
  const seen = (await call(oper, 'GET', 'branding')).json; assert.deepEqual([seen.name, seen.logo.width, seen.logo.dataUrl.slice(0, 23)], ['Trac-Tech Access Systems', 240, 'data:image/jpeg;base64,']);
  assert.equal((await call(oper, 'POST', 'branding', { name: 'Mine' })).status, 403);
  assert.equal((await call(boss, 'POST', 'branding', { logo: 'AAAA' })).status, 400);
  const off = (await call(boss, 'POST', 'branding', { name: '', logo: null })).json; assert.deepEqual(off, { name: '', logo: null });
  assert.ok(reportPdf(store, T, runReport({ store, reports }, T, 'masterfile')).includes('/Width 520'));
  assert.ok(store.auditLog(T).some((a: any) => a.action === 'branding.update'));
});
