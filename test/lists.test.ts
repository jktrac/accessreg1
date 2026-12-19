import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { inflateRawSync } from 'node:zlib';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService, runReport, reportXlsx } from '../src/reports.ts';
import { ReportScheduler } from '../src/schedules.ts';
import { AREAS } from '../src/roles.ts';
import { tableXlsx } from '../src/xlsx.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', PW = 'a-long-password-1';

/** The files inside a ZIP made by xlsx.ts (reads the central directory, checks sizes). */
function unzip(b: Buffer): Record<string, string> {
  const out: Record<string, string> = {}, end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  let at = b.readUInt32LE(end + 16);
  for (let i = 0; i < b.readUInt16LE(end + 10); i++) {
    assert.equal(b.readUInt32LE(at), 0x02014b50);
    const packed = b.readUInt32LE(at + 20), size = b.readUInt32LE(at + 24), nlen = b.readUInt16LE(at + 28), local = b.readUInt32LE(at + 42), name = b.toString('utf8', at + 46, at + 46 + nlen);
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28), data = inflateRawSync(b.subarray(start, start + packed));
    assert.equal(data.length, size, name); out[name] = data.toString('utf8'); at += 46 + nlen;
  }
  return out;
}

test('excel: a workbook with a title block, a frozen bold header with a filter, numbers as numbers and text kept as text', () => {
  const x = tableXlsx({ sheet: 'Head count: by [area]', title: 'Head count', subtitle: ['Acme', '2 row(s).'], columns: ['Area', 'People', 'Card'], rows: [['Gate & <yard>', 12, '00123'], ['Stores\u0001', 0, '']] });
  const f = unzip(x), sheet = f['xl/worksheets/sheet1.xml'];
  assert.deepEqual(Object.keys(f).sort(), ['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml']);
  assert.ok(f['xl/workbook.xml'].includes('name="Head count  by  area "'), 'characters Excel refuses in a sheet name are replaced');
  assert.ok(sheet.includes('<c r="A1" t="inlineStr" s="2"><is><t xml:space="preserve">Head count</t>') && sheet.includes('<c r="A5" t="inlineStr" s="1">'), 'title in row 1, header in row 5 after two subtitle lines and a gap');
  assert.ok(sheet.includes('<pane ySplit="5"') && sheet.includes('<autoFilter ref="A5:C7"/>'));
  assert.ok(sheet.includes('Gate &amp; &lt;yard&gt;') && sheet.includes('<c r="B6"><v>12</v></c>') && sheet.includes('<c r="B7"><v>0</v></c>'), 'escaped text, numbers as numbers');
  assert.ok(sheet.includes('<c r="C6" t="inlineStr"><is><t xml:space="preserve">00123</t>'), 'a card number keeps its leading zeros');
  assert.ok(sheet.includes('>Stores</t>') && !sheet.includes('\u0001') && !sheet.includes('r="C7"'), 'control characters dropped, empty cells left out');
  assert.deepEqual(tableXlsx({ sheet: 's', title: 't', columns: ['a'], rows: [] }), tableXlsx({ sheet: 's', title: 't', columns: ['a'], rows: [] }), 'same input, same bytes');
});

test('events and audit: filters and pages are worked out on the server; a limited user type still sees only its own terminals; reports download as Excel', async t => {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), reports = new ReportService(store);
  svc.addDevice(T, { id: 'gate', name: 'Gate', vendor: 'simulator', host: 'h', direction: 'in', areaId: 'yard' });
  svc.addDevice(T, { id: 'store', name: 'Store', vendor: 'simulator', host: 'h2', direction: 'in', areaId: 'stores' });
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', employeeNo: 'E-77' }), bob = svc.savePerson(T, { firstName: 'Bob', lastName: 'Baker' });
  const t0 = Date.parse('2026-12-01T06:00:00Z'), at = (i: number) => new Date(t0 + i * 60_000).toISOString();
  // 250 events, a minute apart: even ones at the gate, every fifth refused, Ann on every third and Bob on the rest
  for (let i = 0; i < 250; i++) svc.ingestEvent(T, { deviceId: i % 2 ? 'store' : 'gate', deviceEventId: 'e' + i, time: at(i), type: i % 5 === 0 ? 'access_denied' : 'access_granted', userId: i % 3 === 0 ? ann.id : bob.id, credentialType: 'card' });
  svc.ingestEvent('other', { deviceId: 'gate', deviceEventId: 'x', time: at(5), type: 'access_granted', userId: ann.id });
  await auth.createAdmin(T, 'boss', PW, 'admin');
  const sent: any[] = []; (store as any).queueEmail = (_t: string, m: any) => { sent.push(m); };
  const schedules = new ReportScheduler({ store, reports }, () => true);
  const server = createApi(svc, { auth, reports, schedules }); await new Promise<void>(r => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, url = root + '/api/';
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const boss = await login('boss');

  // the old shape still answers: a plain list, newest first
  const plain = (await call(boss, 'GET', 'events?limit=3')).json; assert.deepEqual(plain.map((e: any) => e.deviceEventId), ['e249', 'e248', 'e247']);
  // pages
  const p1 = (await call(boss, 'GET', 'events?paged=1')).json, p3 = (await call(boss, 'GET', 'events?paged=1&offset=200')).json;
  assert.deepEqual([p1.total, p1.rows.length, p1.rows[0].deviceEventId, p3.rows.length, p3.rows.at(-1).deviceEventId], [250, 100, 'e249', 50, 'e0']);
  assert.equal((await call(boss, 'GET', 'events?paged=1&limit=99999')).json.rows.length, 250 > 500 ? 500 : 250);
  // filters, alone and together
  const n = async (q: string, tok = boss) => (await call(tok, 'GET', 'events?paged=1&' + q)).json.total;
  assert.deepEqual([await n('deviceId=gate'), await n('type=access_denied'), await n('deviceId=gate&type=access_denied'), await n('deviceId=nowhere')], [125, 50, 25, 0]);
  assert.deepEqual([await n(`from=${at(10)}&to=${at(19)}`), await n(`from=${at(240)}`), await n(`to=${at(0)}`)], [10, 10, 1]);
  assert.deepEqual([await n('person=ann'), await n('person=e-77'), await n('person=BAKER'), await n('person=nobody'), await n('person=a')], [84, 84, 166, 0, 250], 'by name or number, any case; "a" is in both names');
  assert.equal(await n(`person=ann&type=access_denied&deviceId=gate&from=${at(0)}&to=${at(60)}`), 3, 'events 0, 30 and 60');
  assert.match((await call(boss, 'GET', 'events?paged=1&from=yesterday')).json.error, /"from" is not a date and time/);
  // a user type limited to one area
  const full = Object.fromEntries(Object.keys(AREAS).map(k => [k, 'edit']));
  const role = (await call(boss, 'POST', 'roles', { name: 'Yard', base: 'operator', access: full, areas: ['yard'] })).json;
  await call(boss, 'POST', 'admins', { username: 'yard', password: PW, role: role.id }); const y = await login('yard');
  assert.deepEqual([await n('', y), await n('type=access_denied', y), (await call(y, 'GET', 'events?paged=1&deviceId=store')).status], [125, 25, 404]);
  assert.ok((await call(y, 'GET', 'events?paged=1&limit=500')).json.rows.every((e: any) => e.deviceId === 'gate'));
  assert.equal((await call(y, 'GET', 'audit?paged=1')).status, 403, 'the audit trail stays with admins');

  // audit: 40 entries of our own plus what the set-up above wrote
  for (let i = 0; i < 40; i++) store.audit(T, i % 2 ? 'boss' : 'night_shift', i % 4 === 0 ? 'door.open' : 'door.check', { door: 'D' + i, note: i === 7 ? '100%_sure' : 'ok' });
  store.audit('other', 'boss', 'door.open', { door: 'elsewhere' });
  const au = async (q: string) => (await call(boss, 'GET', 'audit?paged=1&' + q)).json;
  const all = await au('limit=5');
  assert.ok(all.total >= 43 && all.rows.length === 5 && all.rows[0].action === 'door.check' && all.actions.includes('door.open') && all.actions.includes('role.create') && !JSON.stringify(all).includes('elsewhere'));
  assert.deepEqual([(await au('action=door.open')).total, (await au('action=door.')).total, (await au('action=door.&actor=night')).total, (await au('q=' + encodeURIComponent('"D39"'))).total], [10, 40, 20, 1]);
  assert.deepEqual([(await au('q=100%25_sure')).total, (await au('q=100%25')).total, (await au('q=%25')).total], [1, 1, 1], 'a % or _ typed in the box is looked for as itself');
  const pg = await au('action=door.&limit=15&offset=30'); assert.deepEqual([pg.rows.length, pg.rows.at(-1).detail], [10, JSON.stringify({ door: 'D0', note: 'ok' })]);
  assert.deepEqual([(await au('from=2999-01-01T00:00:00Z')).total, (await au('to=2000-01-01T00:00:00Z')).total], [0, 0]);
  assert.ok(Array.isArray((await call(boss, 'GET', 'audit')).json), 'the old shape still answers');
  const csv = await fetch(url + 'audit?format=csv&action=door.open', { headers: { authorization: 'Bearer ' + boss } }), text = await csv.text();
  assert.ok(csv.headers.get('content-type')!.startsWith('text/csv') && text.trim().split('\n').length === 11 && text.includes('When (UTC),Who,What,Details'));
  assert.equal((await au('action=audit.export')).total, 1, 'taking the audit trail out is itself on the audit trail');

  // Excel
  const r = await fetch(url + `reports/transactions?format=xlsx&from=${at(0)}&to=${at(9)}`, { headers: { authorization: 'Bearer ' + boss } }), body = Buffer.from(await r.arrayBuffer());
  assert.deepEqual([r.status, r.headers.get('content-type'), r.headers.get('content-disposition')], [200, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', `attachment; filename="transactions.xlsx"; filename*=UTF-8''transactions.xlsx`]);
  const sheet = unzip(body)['xl/worksheets/sheet1.xml'];
  assert.ok(sheet.includes('10 row(s). Times are') && sheet.includes('Ann Able') && sheet.includes('2026-12-01 08:00') && !sheet.includes('2026-12-01T06:00'), 'times in site time');
  assert.equal((await au('action=report.export')).rows.some((a: any) => a.detail.includes('"format":"xlsx"')), true);
  svc.ingestEvent(T, { deviceId: 'gate', deviceEventId: 'now', time: new Date().toISOString(), type: 'access_granted', userId: ann.id, credentialType: 'card' });
  const count = unzip(reportXlsx(store, T, runReport({ store, reports }, T, 'headcount')))['xl/worksheets/sheet1.xml'];
  assert.match(count, /<c r="[A-Z]\d+"><v>\d+<\/v><\/c>/, 'a count is a number in Excel');
  // on a schedule
  const sc = (await call(boss, 'POST', 'report-schedules', { name: 'Daily doors', report: 'transactions', period: 'last30', frequency: 'daily', time: '06:00', format: 'xlsx', recipients: ['ops@example.com'] })).json;
  assert.equal(sc.format, 'xlsx'); await call(boss, 'POST', `report-schedules/${sc.id}/run`);
  assert.deepEqual(sent.at(-1).attachments.map((f: any) => [f.filename.endsWith('.xlsx'), f.contentType]), [[true, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']]);
  assert.ok(unzip(Buffer.from(sent.at(-1).attachments[0].base64, 'base64'))['xl/workbook.xml'].includes('<sheet name="'));
  assert.match((await call(boss, 'POST', 'report-schedules', { name: 'X', report: 'transactions', period: 'last30', frequency: 'daily', time: '06:00', format: 'docx', recipients: ['ops@example.com'] })).json.error, /choose PDF, Excel, CSV/);

  // the product's own logo: there for the sign-in page, and nothing else under ui/ is
  for (const p of ['/brand/logo.png', '/brand/mark.png', '/favicon.png']) { const g = await fetch(root + p); assert.deepEqual([g.status, g.headers.get('content-type'), Buffer.from(await g.arrayBuffer()).subarray(1, 4).toString()], [200, 'image/png', 'PNG'], p); }
  for (const p of ['/brand/logo-print.png', '/brand/../index.html', '/index.html', '/brand/']) assert.notEqual((await fetch(root + p)).headers.get('content-type'), 'image/png', p);
  const page = await (await fetch(root + '/')).text(); assert.ok(page.includes('<title>TracRegisterOne</title>') && page.includes('/brand/mark.png') && !page.includes('Access Control'));
});
