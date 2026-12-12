import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { inflateSync } from 'node:zlib';
import { Store } from '../src/store.ts';
import { AccessService, HttpError } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { AlertService } from '../src/alerts.ts';
import { ReportService, runReport, reportPdf, reportCsvLocal } from '../src/reports.ts';
import { ReportScheduler, periodRange, nextRun } from '../src/schedules.ts';
import { tablePdf } from '../src/pdf.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';
import { buildMessage } from '../src/mail.ts';

const T = 't';
let seq = 0;
// Site clock = SAST (UTC+2). "Now" is Friday 11 December 2026, 12:00 on site.
const NOW = Date.parse('2026-12-11T10:00:00Z');
const utc = (local: string) => new Date(Date.parse(local + ':00Z') - 120 * 60_000).toISOString();

/** The text drawn on every page of a PDF made by tablePdf (streams inflated, hex strings decoded). */
function pdfText(pdf: Buffer): string[] {
  const raw = pdf.toString('latin1'), pages: string[] = [];
  for (const m of raw.matchAll(/\/Length (\d+) \/Filter \/FlateDecode >>\nstream\n/g)) {
    const start = m.index! + m[0].length, ops = inflateSync(pdf.subarray(start, start + Number(m[1]))).toString('latin1');
    pages.push([...ops.matchAll(/<([0-9a-f]*)> Tj/g)].map(x => Buffer.from(x[1], 'hex').toString('latin1')).join('\n'));
  }
  return pages;
}
/** Every cross-reference entry must point at the object it names, or a strict reader refuses the file. */
function xrefOk(pdf: Buffer): boolean {
  const raw = pdf.toString('latin1'), at = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(raw)?.[1]);
  if (!raw.startsWith('%PDF-1.4') || raw.slice(at, at + 4) !== 'xref') return false;
  const offs = [...raw.slice(at).matchAll(/(\d{10}) 00000 n /g)].map(m => Number(m[1]));
  return offs.length > 0 && offs.every((o, i) => raw.slice(o, o + `${i + 1} 0 obj`.length) === `${i + 1} 0 obj`);
}

function setup() {
  const store = new Store();
  const host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]);
  const reports = new ReportService(store), tna = new TnaService(svc), ctx = { store, reports, tna };
  svc.addDevice(T, { id: 'in', name: 'Gate IN', vendor: 'simulator', host: 'h', areaId: 'yard', direction: 'in' });
  svc.addDevice(T, { id: 'out', name: 'Gate OUT', vendor: 'simulator', host: 'h', areaId: 'yard', direction: 'out' });
  const shift = tna.saveShift(T, { name: 'Day', start: '08:00', end: '17:00', breakMinutes: 60, graceLateMinutes: 5, graceEarlyMinutes: 5 });
  const person = (first: string, extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: 'Test', tna: true, shiftId: shift.id, ...extra });
  const punch = (p: { id: string } | undefined, dev: string, local: string, type: any = 'access_granted') =>
    svc.ingestEvent(T, { deviceId: dev, deviceEventId: String(++seq), time: utc(local), type, userId: p?.id, credentialType: 'card' });
  const ann = person('Ann', { department: 'Warehouse', company: 'Trac-Tech' }), ben = person('Ben', { department: 'Office', company: 'Trac-Tech' });
  const con = person('Con', { kind: 'contractor', company: 'ACME Cleaning', department: 'warehouse ' });
  // Thursday 10 December: Ann on time, Ben 40 minutes late, Con (contractor) in and out
  punch(ann, 'in', '2026-12-10T07:55'); punch(ann, 'out', '2026-12-10T17:02');
  punch(ben, 'in', '2026-12-10T08:40'); punch(ben, 'out', '2026-12-10T17:00');
  punch(con, 'in', '2026-12-10T09:00'); punch(con, 'out', '2026-12-10T12:00'); punch(undefined, 'in', '2026-12-10T13:00', 'access_denied');
  // Friday 11 December: Ann and Con are in
  punch(ann, 'in', '2026-12-11T07:50'); punch(con, 'in', '2026-12-11T09:10');
  return { store, svc, reports, tna, ctx, ann, ben, con, person, punch };
}

test('pdf: a valid file with the title, a header on every page, wrapped cells and page numbers', () => {
  const rows = Array.from({ length: 150 }, (_, i) => [`2026-12-10 07:${String(i % 60).padStart(2, '0')}`, i === 3 ? 'Zoë Müller – “Skip” 张伟' : 'Thandi Nkosi', i === 5 ? 'long reason '.repeat(60) : '']);
  const pdf = tablePdf({ title: 'Access history', subtitle: ['Department: Warehouse.'], columns: ['Time', 'Person', 'Reason'], rows, footer: 'Printed 2026-12-11 12:00' });
  assert.ok(xrefOk(pdf), 'cross-reference table is exact');
  const pages = pdfText(pdf);
  assert.ok(pages.length >= 4 && new RegExp(`/Count ${pages.length} `).test(pdf.toString('latin1')));
  assert.ok(pages[0].includes('Access history') && pages[0].includes('Department: Warehouse.') && !pages[1].includes('Access history'), 'title on the first page only');
  pages.forEach((p, i) => { assert.ok(p.includes('Time\nPerson\nReason'), 'column headings repeat'); assert.ok(p.includes(`Page ${i + 1} of ${pages.length}`) && p.includes('Printed 2026-12-11 12:00')); });
  const all = pages.join('\n');
  assert.equal((all.match(/Thandi Nkosi/g) ?? []).length, 149, 'no row is lost at a page break');
  assert.ok(all.includes('Zoë Müller \x96 \x93Skip\x94 ??'), 'accents and typographic marks print; other scripts become ?');
  assert.equal((all.match(/long reason/g) ?? []).length < 60, true, 'a huge cell is cut off'); assert.ok(/long\.\.\.|reason\.\.\.|\.\.\./.test(all));
  const empty = tablePdf({ title: 'Absent', columns: ['Date', 'Name'], rows: [] });
  assert.ok(xrefOk(empty) && pdfText(empty)[0].includes('Nothing to show.'));
  assert.ok(xrefOk(tablePdf({ title: '', columns: [], rows: [['x']] })), 'odd input still gives a valid file');
});

test('report filters: person type, department, company, terminal and event narrow every report and are named', () => {
  const { ctx, ann, con, person } = setup(), run = (k: string, p: any = {}) => runReport(ctx, T, k, p, NOW);
  const week = { from: utc('2026-12-05T00:00'), to: utc('2026-12-11T23:59') };
  assert.equal(run('transactions', week).rows.length, 9);
  const wh = run('transactions', { ...week, department: 'Warehouse' });
  assert.deepEqual([...new Set(wh.rows.map(r => r.person))].sort(), ['Ann Test', 'Con Test'], 'department matches whatever the capitals or stray spaces');
  assert.deepEqual(wh.filters, ['Department: Warehouse']);
  assert.deepEqual(run('transactions', { ...week, department: 'Warehouse', personKind: 'contractor', deviceId: 'out' }).rows.map(r => [r.person, r.device]), [['Con Test', 'Gate OUT']]);
  assert.deepEqual(run('transactions', { ...week, type: 'access_denied' }).rows.map(r => r.person), ['']);
  assert.equal(run('transactions', { ...week, userId: ann.id }).rows.length, 3);
  assert.deepEqual(run('transactions', { ...week, userId: ann.id, deviceId: 'in' }).filters, ['Person: Ann Test', 'Terminal: Gate IN']);
  assert.deepEqual(run('onsite').rows.map(r => r.name), ['Ann Test', 'Con Test']);
  assert.deepEqual(run('onsite', { company: 'acme cleaning' }).rows.map(r => r.name), ['Con Test']);
  assert.deepEqual(run('headcount', { personKind: 'employee' }).rows, [{ area: 'yard', employee: 1, contractor: 0, visitor: 0, total: 1 }]);
  assert.deepEqual(run('muster', { department: 'Office' }).rows, []);
  assert.deepEqual(run('masterfile', { personKind: 'contractor' }).rows.map(r => r.firstName), ['Con']);
  // time & attendance reports take the same filters; the period is read as whole days of site time
  const thu = { from: utc('2026-12-10T00:00'), to: utc('2026-12-10T23:59') };
  assert.deepEqual(run('tna.late', thu).rows.map(r => [r.name, r.lateMin]), [['Ben Test', 40], ['Con Test', 60]]);
  assert.deepEqual(run('tna.late', { ...thu, personKind: 'employee' }).rows.map(r => r.name), ['Ben Test']);
  assert.deepEqual(run('tna.timesheet', { ...thu, userId: con.id }).rows.map(r => [r.date, r.name, r.workedHours]), [['2026-12-10', 'Con Test', 3]]);
  assert.deepEqual(run('tna.hours', { ...thu, department: 'Office' }).rows.map(r => r.name), ['Ben Test']);
  assert.deepEqual(run('tna.late', thu).columns.map(c => c[1]), ['Date', 'Name', 'Employee no.', 'Shift', 'First in', 'Late (min)']);
  person('Dee', { department: 'Office' });                         // never swiped
  assert.deepEqual(run('inactivity', { days: 30 }).rows.map(r => r.name), ['Dee Test']);
  assert.deepEqual(run('inactivity', { days: 30, department: 'Warehouse' }).rows, []);
  assert.throws(() => run('nope'), (e: any) => e instanceof HttpError && e.status === 404);
  assert.throws(() => run('onsite', { personKind: 'robot' }), (e: any) => e.status === 400);
  assert.throws(() => run('transactions', { from: week.to, to: week.from }), (e: any) => e.status === 400);
  assert.throws(() => runReport({ store: ctx.store, reports: ctx.reports }, T, 'tna.late', thu, NOW), (e: any) => e.status === 404, 'no T&A module, no T&A reports');
});

test('printed and emailed reports show site time and say what was filtered', () => {
  const { ctx, store } = setup();
  const r = runReport(ctx, T, 'transactions', { from: utc('2026-12-10T00:00'), to: utc('2026-12-10T23:59'), department: 'Office' }, NOW);
  const text = pdfText(reportPdf(store, T, r, NOW)).join('\n');
  assert.ok(text.includes('Access history') && text.includes('2026-12-10 00:00 to 2026-12-10 23:59') && text.includes('Department: Office.') && text.includes('2 row(s). Times are UTC+02:00.'));
  assert.ok(text.includes('2026-12-10 08:40') && text.includes('access granted') && !text.includes('T06:40'), 'times are converted, not printed in UTC');
  assert.ok(text.includes('Printed 2026-12-11 12:00'));
  const csv = reportCsvLocal(store, T, r).split('\r\n');
  assert.equal(csv[0], '﻿Time,Device,Area,Direction,Event,Person,Credential,Reason');
  assert.equal(csv[1], '2026-12-10 17:00,Gate OUT,yard,out,access granted,Ben Test,card,');
  const mf = pdfText(reportPdf(store, T, runReport(ctx, T, 'masterfile', {}, NOW), NOW))[0];
  assert.ok(mf.includes('Department') && !mf.includes('ID number') && mf.includes('The CSV has every column.'), 'the masterfile PDF leaves out ID numbers and says the CSV is complete');
});

test('schedule times: periods are whole site days; the next run is the next matching day at the set time', () => {
  const iso = (r: { from: string; to: string }) => [r.from, r.to];
  assert.deepEqual(iso(periodRange('yesterday', NOW, 120)), ['2026-12-09T22:00:00.000Z', '2026-12-10T21:59:59.999Z']);
  assert.deepEqual(iso(periodRange('yesterday', Date.parse('2026-12-10T22:30:00Z'), 120)), ['2026-12-09T22:00:00.000Z', '2026-12-10T21:59:59.999Z'], '00:30 on site is already the next day');
  assert.deepEqual(iso(periodRange('today', NOW, 120)), ['2026-12-10T22:00:00.000Z', '2026-12-11T10:00:00.000Z']);
  assert.deepEqual(iso(periodRange('last7', NOW, 120)), ['2026-12-03T22:00:00.000Z', '2026-12-10T21:59:59.999Z']);
  assert.deepEqual(iso(periodRange('lastWeek', NOW, 120)), ['2026-11-29T22:00:00.000Z', '2026-12-06T21:59:59.999Z'], 'Monday 30 November to Sunday 6 December');
  assert.deepEqual(iso(periodRange('lastWeek', Date.parse('2026-12-13T12:00:00Z'), 120)), ['2026-11-29T22:00:00.000Z', '2026-12-06T21:59:59.999Z'], 'on a Sunday the week is not yet over');
  assert.deepEqual(iso(periodRange('lastMonth', NOW, 120)), ['2026-10-31T22:00:00.000Z', '2026-11-30T21:59:59.999Z']);
  assert.deepEqual(iso(periodRange('lastMonth', Date.parse('2027-01-01T00:30:00Z'), 120)), ['2026-11-30T22:00:00.000Z', '2026-12-31T21:59:59.999Z'], 'across a year end');
  assert.deepEqual(iso(periodRange('thisMonth', NOW, 120)), ['2026-11-30T22:00:00.000Z', '2026-12-11T10:00:00.000Z']);
  assert.throws(() => periodRange('whenever', NOW, 120));
  const next = (s: any, after = NOW) => new Date(nextRun(s, after, 120)).toISOString();
  assert.equal(next({ frequency: 'daily', time: '06:30' }), '2026-12-12T04:30:00.000Z', '06:30 has passed today');
  assert.equal(next({ frequency: 'daily', time: '13:00' }), '2026-12-11T11:00:00.000Z');
  assert.equal(next({ frequency: 'daily', time: '12:00' }), '2026-12-12T10:00:00.000Z', 'exactly now is not "after now"');
  assert.equal(next({ frequency: 'daily', time: '00:15' }, Date.parse('2026-12-11T21:00:00Z')), '2026-12-11T22:15:00.000Z', 'a run just after midnight on site is still the same UTC evening');
  assert.equal(next({ frequency: 'weekly', time: '06:30', weekday: 1 }), '2026-12-14T04:30:00.000Z');
  assert.equal(next({ frequency: 'weekly', time: '13:00', weekday: 5 }), '2026-12-11T11:00:00.000Z', 'later today counts');
  assert.equal(next({ frequency: 'monthly', time: '06:30', monthDay: 1 }), '2027-01-01T04:30:00.000Z');
  assert.equal(next({ frequency: 'monthly', time: '06:30', monthDay: 28 }, Date.parse('2027-02-28T10:00:00Z')), '2027-03-28T04:30:00.000Z');
});

test('scheduled reports: validated, emailed with PDF and CSV attached at the set time, and never sent twice or late', () => {
  const { ctx, store, svc } = setup();
  // what the mail queue would hand to the mail server, as the finished message text (sending itself is covered by the alert tests)
  const sent: { to: string[]; data: string }[] = [];
  const deliver = (now: number) => { for (const row of store.dueEmails(now)) { sent.push({ to: row.msg.to, data: buildMessage(alerts.mailSettings(T)!, row.msg) }); store.emailSent(row.id, now); } };
  const header = (data: string, name: string) => (data.split('\r\n\r\n')[0].split('\r\n').find(l => l.startsWith(name + ':')) ?? '').slice(name.length + 1).trim();
  const alerts = new AlertService(svc, { allowLoopback: true });
  const sched = new ReportScheduler(ctx, tn => !!alerts.mailSettings(tn));
  const good = { name: 'Late yesterday', report: 'tna.late', period: 'yesterday', params: { personKind: 'employee', deviceId: 'ignored: not a filter of this report' }, frequency: 'daily', time: '06:30', format: 'both', recipients: 'HR@example.co.za; hr@example.co.za, ops@example.co.za' };
  const bad = (over: any, re: RegExp) => assert.throws(() => sched.save(T, { ...good, ...over }, 'adm', NOW), (e: any) => e.status === 400 && re.test(e.message), JSON.stringify(over));
  bad({ name: ' ' }, /name/); bad({ report: 'nope' }, /choose a report/); bad({ report: 'masterfile' }, /ID numbers/); bad({ period: 'whenever' }, /period/); bad({ frequency: 'hourly' }, /daily/);
  bad({ time: '6:30' }, /06:30/); bad({ time: '24:00' }, /06:30/); bad({ frequency: 'weekly' }, /day of the week/); bad({ frequency: 'monthly', monthDay: 31 }, /1 to 28/); bad({ format: 'docx' }, /PDF/);
  bad({ recipients: '' }, /at least one/); bad({ recipients: 'ops@example.co.za, not-an-address' }, /not an email address/);
  const s = sched.save(T, good, 'adm', NOW);
  assert.deepEqual([s.recipients, s.params, s.nextRunAt, s.enabled, s.skipEmpty], [['hr@example.co.za', 'ops@example.co.za'], { personKind: 'employee' }, '2026-12-12T04:30:00.000Z', true, false]);
  assert.throws(() => sched.save(T, { ...good, id: 'missing' }, 'adm', NOW), (e: any) => e.status === 404);

  // before a mail server exists the run is recorded as not sent, and the schedule still moves on
  const due = Date.parse('2026-12-12T04:30:20Z');
  assert.equal(sched.tick(due - 60_000), 0, 'not due yet');
  sched.tick(due);
  assert.match(sched.list(T)[0].lastResult!, /no mail server/); assert.equal(sched.list(T)[0].nextRunAt, '2026-12-13T04:30:00.000Z'); assert.equal(store.emailLog(T).length, 0);
  alerts.setMailSettings(T, { host: '127.0.0.1', port: 2525, security: 'none', fromAddress: 'access@trac-tech.co.za' }, 'adm');

  // "Send now" on Friday reports Thursday: Ben was late (Con is a contractor and filtered out)
  assert.match(sched.runNow(T, s.id, 'adm', NOW).result, /Queued for 2 recipient\(s\): 1 row/);
  assert.equal(sched.list(T)[0].nextRunAt, '2026-12-13T04:30:00.000Z', 'sending now does not move the schedule');
  assert.deepEqual(store.emailLog(T)[0].files, ['Late yesterday 2026-12-11.pdf', 'Late yesterday 2026-12-11.csv']);
  deliver(NOW); assert.equal(sent.length, 1);
  const m = sent[0], bound = /boundary="([^"]+)"/.exec(m.data)![1], parts = m.data.split('--' + bound).slice(1, -1).map(p => { const [head, ...body] = p.trim().split('\r\n\r\n'); return { head, data: Buffer.from(body.join('').replace(/\r\n/g, ''), 'base64') }; });
  assert.deepEqual([m.to, header(m.data, 'Subject')], [['hr@example.co.za', 'ops@example.co.za'], 'Late yesterday (2026-12-11)']);
  assert.equal(parts.length, 3);
  assert.match(parts[0].data.toString('utf8'), /^Late arrivals: Late yesterday\n2026-12-10 to 2026-12-10\nType: employee\.\n1 row\(s\)\.\n\nThe report is attached\./);
  assert.match(parts[1].head, /Content-Type: application\/pdf; name="Late yesterday 2026-12-11.pdf"[\s\S]*Content-Disposition: attachment; filename="Late yesterday 2026-12-11.pdf"/);
  assert.ok(xrefOk(parts[1].data), 'the PDF arrives intact'); const page = pdfText(parts[1].data)[0];
  assert.ok(page.includes('Ben Test') && page.includes('2026-12-10 08:40') && page.includes('40') && !page.includes('Con Test'));
  assert.equal(parts[2].data.toString('utf8'), '﻿Date,Name,Employee no.,Shift,First in,Late (min)\r\n2026-12-10,Ben Test,,Day,2026-12-10 08:40,40\r\n');
  assert.ok(!JSON.stringify(store.dueEmails(NOW + 9e9)).includes('attachments') && !(store as any).db.prepare('select json from email').all().some((r: any) => r.json.includes('attachments')), 'attached files are not kept once delivered');

  // the scheduled run itself: once at the due time, not again on the next tick
  const sat = Date.parse('2026-12-13T04:30:10Z');                 // reports Saturday 12th: nobody was late (nobody worked)
  assert.equal(sched.tick(sat), 1); assert.equal(sched.tick(sat + 30_000), 0);
  assert.equal(sched.list(T)[0].nextRunAt, '2026-12-14T04:30:00.000Z');
  deliver(sat); assert.equal(sent.length, 2);
  assert.match(Buffer.from(sent[1].data.split('\r\n\r\n')[2].split('--')[0].replace(/\r\n/g, ''), 'base64').toString(), /nothing to report for this period/);
  // "skip when empty" sends nothing; a disabled schedule does nothing; a run missed by more than a day is skipped
  sched.save(T, { ...sched.list(T)[0], skipEmpty: true }, 'adm', sat);
  sched.tick(Date.parse('2026-12-14T04:30:10Z')); assert.match(sched.list(T)[0].lastResult!, /Nothing to report/); deliver(sat + 2 * 86_400_000); assert.equal(sent.length, 2);
  sched.tick(Date.parse('2026-12-20T09:00:00Z')); assert.match(sched.list(T)[0].lastResult!, /Skipped: the server was not running/); assert.equal(sched.list(T)[0].nextRunAt, '2026-12-21T04:30:00.000Z');
  sched.save(T, { ...sched.list(T)[0], enabled: false }, 'adm', Date.parse('2026-12-20T09:00:00Z'));
  assert.equal(sched.tick(Date.parse('2026-12-21T05:00:00Z')), 0);
  sched.remove(T, s.id, 'adm'); assert.deepEqual(sched.list(T), []);
  assert.ok(store.auditLog(T).some((a: any) => a.action === 'report.schedule.create') && store.auditLog(T).some((a: any) => a.action === 'report.schedule.run'));
});

test('report API: filters, PDF download, options for the screen; schedules are for admins only', async t => {
  const { ctx, store, svc } = setup();
  const alerts = new AlertService(svc, { allowLoopback: true }), schedules = new ReportScheduler(ctx, () => true);
  const server = createApi(svc, { tokens: { tok: T }, reports: ctx.reports, tna: ctx.tna, alerts, schedules }); await new Promise<void>(r => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`, get = (p: string) => fetch(url + p, { headers: { authorization: 'Bearer tok' } });
  const opt: any = await (await get('reports/options')).json();
  assert.deepEqual([opt.departments, opt.companies, opt.zoneOffsetMinutes], [['Office', 'Warehouse'], ['ACME Cleaning', 'Trac-Tech'], 120]);
  assert.ok(opt.reports['tna.late'] && opt.reports.masterfile && opt.periods.yesterday && opt.weekdays.length === 7);
  const q = `from=${encodeURIComponent(utc('2026-12-10T00:00'))}&to=${encodeURIComponent(utc('2026-12-10T23:59'))}`;
  const j: any = await (await get(`reports/transactions?${q}&department=Office`)).json();
  assert.deepEqual([j.rows.length, j.filters, j.columns[0]], [2, ['Department: Office'], ['time', 'Time']]);
  const pdf = await get(`reports/tna.late?${q}&format=pdf`);
  assert.deepEqual([pdf.status, pdf.headers.get('content-type'), pdf.headers.get('content-disposition'), pdf.headers.get('cache-control')], [200, 'application/pdf', `attachment; filename="tna-late.pdf"; filename*=UTF-8''tna-late.pdf`, 'no-store']);
  const buf = Buffer.from(await pdf.arrayBuffer()); assert.ok(xrefOk(buf) && pdfText(buf)[0].includes('Ben Test'));
  const csv = await (await get(`reports/tna.late?${q}&format=csv&personKind=employee`)).text();
  assert.equal(csv, 'Date,Name,Employee no.,Shift,First in,Late (min)\r\n2026-12-10,Ben Test,,Day,2026-12-10T06:40:00.000Z,40\r\n');
  assert.equal((await get('reports/nope')).status, 404); assert.equal((await get('reports/onsite?personKind=robot')).status, 400);
  assert.ok(store.auditLog(T).filter((a: any) => a.action === 'report.export').length === 2, 'each export is on the audit trail');
  const post = (p: string, body: any) => fetch(url + p, { method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const made = await post('report-schedules', { name: 'On site at noon', report: 'onsite', frequency: 'weekly', weekday: 1, time: '12:00', format: 'pdf', recipients: ['ops@example.co.za'] });
  assert.equal(made.status, 200); const id = ((await made.json()) as any).id;
  assert.equal(((await (await get('report-schedules')).json()) as any)[0].name, 'On site at noon');
  assert.equal((await post('report-schedules', { name: 'x', report: 'masterfile', frequency: 'daily', time: '06:00', recipients: 'a@b.co.za' })).status, 400);
  assert.match(((await (await post(`report-schedules/${id}/run`, {})).json()) as any).result, /Queued for 1 recipient/);
  assert.equal((await fetch(url + 'report-schedules/' + id, { method: 'DELETE', headers: { authorization: 'Bearer tok' } })).status, 200);
});
