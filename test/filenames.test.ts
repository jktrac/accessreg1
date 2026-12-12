import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService } from '../src/reports.ts';
import { ReportScheduler } from '../src/schedules.ts';
import { TnaService } from '../src/tna.ts';
import { fileBase, disposition, getNaming, setNaming, type FileNaming } from '../src/filenames.ts';
import { buildMessage } from '../src/mail.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', PW = 'a-long-password-1';
const at = Date.parse('2026-12-12T12:30:45Z'), o = { plain: 'transactions', label: 'Access history', by: 'jk', now: at, offset: 120 };
const n = (x: Partial<FileNaming>): FileNaming => ({ heading: '', reportName: false, date: '', by: false, sep: '-', ...x });

test('file names: each part is optional, a blank part is left out, and the result is safe on every system', () => {
  assert.equal(fileBase(undefined, o), 'transactions', 'no convention: the plain built-in name');
  assert.equal(fileBase(n({}), o), 'transactions', 'everything blank: the same');
  assert.equal(fileBase(n({ heading: 'Acme Foods', reportName: true, date: 'datetime', by: true }), o), 'Acme Foods - Access history - 2026-12-12 14h30 - jk', 'all four, in site time (UTC+2)');
  assert.equal(fileBase(n({ heading: 'Acme Foods', reportName: true, date: 'date', by: true }), o), 'Acme Foods - Access history - 2026-12-12 - jk');
  assert.equal(fileBase(n({ reportName: true, date: 'date' }), o), 'Access history - 2026-12-12');
  assert.equal(fileBase(n({ heading: 'Acme' }), o), 'Acme'); assert.equal(fileBase(n({ by: true }), o), 'jk'); assert.equal(fileBase(n({ date: 'datetime' }), o), '2026-12-12 14h30');
  assert.equal(fileBase(n({ reportName: true, by: true }), { ...o, by: 'system' }), 'Access history - system');
  assert.equal(fileBase(n({ heading: 'Acme Foods', reportName: true, date: 'datetime', by: true, sep: '_' }), o), 'Acme_Foods_Access_history_2026-12-12_14h30_jk');
  assert.equal(fileBase(n({ heading: 'Acme Foods', reportName: true, date: 'date', sep: ' ' }), o), 'Acme Foods Access history 2026-12-12');
  assert.equal(fileBase(n({ date: 'date' }), { ...o, now: Date.parse('2026-12-31T23:10:00Z') }), '2027-01-01', 'the date is the site\'s, not UTC');
  assert.equal(fileBase(n({ reportName: true, by: true }), { ...o, label: 'In/Out: "late" <list>?', by: '..\\..\\etc/passwd' }), 'In Out late list - etc passwd', 'nothing that can leave the folder or upset Windows');
  assert.equal(fileBase(n({ reportName: true }), { ...o, label: ' / ' }), 'transactions', 'a name with nothing usable in it falls back');
  assert.ok(fileBase(n({ heading: 'x'.repeat(60), reportName: true, by: true }), { ...o, label: 'y'.repeat(200) }).length <= 150);
  assert.equal(disposition('Access history - 2026-12-12.pdf'), `attachment; filename="Access history - 2026-12-12.pdf"; filename*=UTF-8''Access%20history%20-%202026-12-12.pdf`);
  assert.equal(disposition('Café "Zoë" (1).csv'), `attachment; filename="Caf_ _Zo__ (1).csv"; filename*=UTF-8''Caf%C3%A9%20%22Zo%C3%AB%22%20%281%29.csv`);
  const store = new Store();
  assert.equal(getNaming(store, T), undefined);
  assert.deepEqual(setNaming(store, T, { heading: '  Acme: Foods/CPT  ', reportName: true, date: 'date', by: false, sep: '_' }, 'boss'), { heading: 'Acme Foods CPT', reportName: true, date: 'date', by: false, sep: '_' });
  assert.equal(getNaming(store, T)!.heading, 'Acme Foods CPT'); assert.equal(getNaming(store, 'other'), undefined);
  for (const bad of [{ date: 'yesterday' }, { sep: '/' }, { sep: '..' }, null, 'x']) assert.throws(() => setNaming(store, T, bad as any), /date must be|choose a dash|send the file naming/);
  setNaming(store, T, { heading: ' ', reportName: false, date: '', by: false }); assert.equal(getNaming(store, T), undefined, 'saving everything blank goes back to plain names');
  // an emailed file keeps its extension when the name is long, and its accents for mail programs that understand them
  const mail = (filename: string) => buildMessage({ host: 'h', port: 25, security: 'none', fromAddress: 'a@example.com' } as any, { to: ['b@example.com'], subject: 's', text: 't', attachments: [{ filename, contentType: 'application/pdf', base64: 'AAAA' }] } as any);
  assert.match(mail('y'.repeat(300) + '.pdf'), /filename="y{160}\.pdf"/);
  assert.match(mail('Café - Access history.pdf'), /filename="Caf_ - Access history\.pdf"; filename\*=UTF-8''Caf%C3%A9%20-%20Access%20history\.pdf/);
  assert.ok(!mail('Plain name.pdf').includes('filename*'));
});

test('file names: downloads, the audit trail, time & attendance exports and emailed reports all follow the setting; only an admin changes it', async t => {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), reports = new ReportService(store), tna = new TnaService(svc);
  svc.addDevice(T, { id: 'gate', name: 'Gate', vendor: 'simulator', host: 'h', direction: 'in', areaId: 'yard' });
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able' });
  svc.ingestEvent(T, { deviceId: 'gate', deviceEventId: 'e1', time: new Date().toISOString(), type: 'access_granted', userId: ann.id, credentialType: 'card' });
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'oper', PW, 'operator');
  const sent: any[] = []; (store as any).queueEmail = (_t: string, m: any) => { sent.push(m); };
  const schedules = new ReportScheduler({ store, reports }, () => true);
  const server = createApi(svc, { auth, reports, schedules, tna }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const nameOf = async (tok: string, p: string) => { const r = await fetch(url + p, { headers: { authorization: 'Bearer ' + tok } }); await r.arrayBuffer(); const cd = r.headers.get('content-disposition') ?? ''; return decodeURIComponent(/filename\*=UTF-8''(.+)$/.exec(cd)?.[1] ?? `(${r.status})`); };
  const boss = await login('boss'), oper = await login('oper'), day = '\\d{4}-\\d\\d-\\d\\d';
  const sc = (await call(boss, 'POST', 'report-schedules', { name: 'Morning doors', report: 'transactions', period: 'last30', frequency: 'daily', time: '06:00', format: 'both', recipients: ['ops@example.com'] })).json;
  const emailed = async () => { await call(boss, 'POST', `report-schedules/${sc.id}/run`); return sent.at(-1).attachments.map((f: any) => f.filename); };

  // before anything is set: the plain names, as always
  assert.deepEqual((await call(boss, 'GET', 'file-naming')).json, { naming: { heading: '', reportName: false, date: '', by: false, sep: '-' }, example: 'transactions.pdf' });
  assert.deepEqual([await nameOf(boss, 'reports/transactions?format=csv'), await nameOf(boss, 'reports/onsite?format=xlsx'), await nameOf(boss, 'audit?format=csv'), await nameOf(boss, 'tna/summary?format=csv')], ['transactions.csv', 'onsite.xlsx', 'audit-trail.csv', 'tna-summary.csv']);
  for (const f of await emailed()) assert.match(f, new RegExp(`^Morning doors ${day}\\.(pdf|csv)$`));

  // a preview changes nothing; saving does; an operator can do neither
  const want = { heading: 'Acme Foods', reportName: true, date: 'date', by: true, sep: '-' };
  const pv = (await call(boss, 'POST', 'file-naming', { ...want, preview: true })).json; assert.match(pv.example, new RegExp(`^Acme Foods - Access history - ${day} - boss\\.pdf$`));
  assert.equal(await nameOf(boss, 'reports/transactions?format=csv'), 'transactions.csv');
  assert.deepEqual([(await call(oper, 'GET', 'file-naming')).status, (await call(oper, 'POST', 'file-naming', want)).status], [403, 403]);
  assert.equal((await call(boss, 'POST', 'file-naming', { ...want, date: 'tomorrow' })).status, 400);
  assert.deepEqual((await call(boss, 'POST', 'file-naming', want)).json.naming, want);
  assert.ok((store.auditLog(T) as any[]).some(a => a.action === 'settings.file_naming' && a.actor === 'boss' && a.detail.includes('Acme Foods')));

  // every produced file follows it, named after the report as the system shows it and the person who made it
  assert.match(await nameOf(boss, 'reports/transactions?format=csv'), new RegExp(`^Acme Foods - Access history - ${day} - boss\\.csv$`));
  assert.match(await nameOf(oper, 'reports/onsite?format=xlsx'), new RegExp(`^Acme Foods - Who is on site - ${day} - oper\\.xlsx$`));
  assert.match(await nameOf(boss, 'reports/headcount?format=pdf'), new RegExp(`^Acme Foods - Headcount by area - ${day} - boss\\.pdf$`));
  assert.match(await nameOf(boss, 'audit?format=csv'), new RegExp(`^Acme Foods - Audit trail - ${day} - boss\\.csv$`));
  assert.match(await nameOf(boss, 'tna/summary?format=csv'), new RegExp(`^Acme Foods - .+ - ${day} - boss\\.csv$`));
  const files = await emailed(); assert.equal(files.length, 2);
  for (const f of files) assert.match(f, new RegExp(`^Acme Foods - Access history - ${day} - system\\.(pdf|csv)$`), 'a scheduled email is produced by "system"');

  // parts switched off disappear; all off returns to the plain names
  await call(boss, 'POST', 'file-naming', { heading: '', reportName: true, date: '', by: false, sep: '_' });
  assert.deepEqual([await nameOf(boss, 'reports/transactions?format=csv'), (await emailed())[0]], ['Access_history.csv', 'Access_history.pdf']);
  await call(boss, 'POST', 'file-naming', { heading: '', reportName: false, date: '', by: false });
  assert.equal(await nameOf(boss, 'reports/transactions?format=csv'), 'transactions.csv'); assert.match((await emailed())[0], /^Morning doors /);
});
