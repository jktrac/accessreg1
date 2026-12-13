import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { TnaService } from '../src/tna.ts';
import { ProfileService } from '../src/profiles.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';
import { PRESETS, easter } from '../src/holidays.ts';
import { isOpen, todaysBands, validateSchedule } from '../src/schedule.ts';
import type { Schedule } from '../src/types.ts';

const T = 'acme', PW = 'Correct-Horse-Battery-9';
const at = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+02:00`), SAST = 120;

test('South African public holidays: the twelve days, Easter worked out, and the Monday after a Sunday holiday', () => {
  assert.deepEqual([easter(2026), easter(2027), easter(2028)], ['2026-04-05', '2027-03-28', '2028-04-16']);
  const y26 = PRESETS.ZA.of(2026), y27 = PRESETS.ZA.of(2027), find = (l: any[], d: string) => l.find(h => h.date === d)?.name;
  assert.deepEqual([find(y26, '2026-04-03'), find(y26, '2026-04-06'), find(y26, '2026-08-09'), find(y26, '2026-08-10'), y26.length], ['Good Friday', 'Family Day', 'National Women\'s Day', 'National Women\'s Day (observed)', 13]);
  assert.deepEqual([find(y27, '2027-03-21'), find(y27, '2027-03-22'), find(y27, '2027-03-26'), find(y27, '2027-03-29'), find(y27, '2027-12-26'), find(y27, '2027-12-27'), y27.length],
    ['Human Rights Day', 'Human Rights Day (observed)', 'Good Friday', 'Family Day', 'Day of Goodwill', 'Day of Goodwill (observed)', 14]);
  // Christmas on a Sunday: the Monday after is already the Day of Goodwill, so no extra day is made up (that takes a proclamation)
  const y22 = PRESETS.ZA.of(2022); assert.deepEqual([find(y22, '2022-12-26'), find(y22, '2022-12-27')], ['Day of Goodwill', undefined]);
});

test('a schedule on a public holiday: as a normal day, closed, or its own holiday times, also past midnight', () => {
  const cal = (d: string) => d === '2026-12-16';                        // a Wednesday
  const base = { id: 's', tenantId: T, name: 'Day', windows: [{ days: [1, 2, 3, 4, 5], start: '08:00', end: '17:00' }] } as Schedule;
  assert.equal(isOpen(base, at('2026-12-16', '10:00'), SAST, cal), true, 'nothing chosen: a holiday is a normal day');
  assert.equal(isOpen({ ...base, onHoliday: 'closed' }, at('2026-12-16', '10:00'), SAST, cal), false); assert.equal(isOpen({ ...base, onHoliday: 'closed' }, at('2026-12-17', '10:00'), SAST, cal), true);
  const half = { ...base, onHoliday: 'bands', holidayWindows: [{ start: '08:00', end: '12:00' }] } as Schedule;
  assert.deepEqual([isOpen(half, at('2026-12-16', '11:59'), SAST, cal), isOpen(half, at('2026-12-16', '12:00'), SAST, cal), isOpen(half, at('2026-12-15', '13:00'), SAST, cal)], [true, false, true]);
  assert.deepEqual(todaysBands([half], at('2026-12-16', '06:00'), SAST, cal), [[480, 720]]); assert.deepEqual(todaysBands([{ ...base, onHoliday: 'closed' }], at('2026-12-16', '06:00'), SAST, cal), []);
  // a night shift: Tuesday's 22:00-06:00 still runs into the holiday morning; the holiday's own night starts at 23:00 and runs into Thursday
  const night = { id: 'n', tenantId: T, name: 'Night', windows: [{ days: [1, 2, 3, 4, 5], start: '22:00', end: '06:00' }], onHoliday: 'bands', holidayWindows: [{ start: '23:00', end: '05:00' }] } as Schedule;
  assert.deepEqual([isOpen(night, at('2026-12-16', '05:30'), SAST, cal), isOpen(night, at('2026-12-16', '22:30'), SAST, cal), isOpen(night, at('2026-12-16', '23:30'), SAST, cal), isOpen(night, at('2026-12-17', '04:59'), SAST, cal), isOpen(night, at('2026-12-17', '05:30'), SAST, cal)], [true, false, true, true, false]);
  assert.deepEqual(todaysBands([night], at('2026-12-16', '12:00'), SAST, cal), [[0, 360], [1380, 1440]]); assert.deepEqual(todaysBands([night], at('2026-12-17', '12:00'), SAST, cal), [[0, 300], [1320, 1440]]);
  // a schedule's own closed dates still close it, whatever the calendar says; a terminal's copy carries the dates with it
  assert.equal(isOpen({ ...base, holidays: ['2026-12-15'] }, at('2026-12-15', '10:00'), SAST, cal), false); assert.equal(isOpen({ ...base, onHoliday: 'closed', calendar: ['2026-12-16'] }, at('2026-12-16', '10:00'), SAST), false);
  assert.match(validateSchedule({ name: 'x', windows: [], onHoliday: 'sometimes' })!, /normal, closed or bands/); assert.match(validateSchedule({ name: 'x', windows: [], holidayWindows: Array(6).fill({ start: '08:00', end: '09:00' }) })!, /at most 5 time bands/);
});

test('the public holiday calendar: recorded once, it closes doors at the terminal and pays holiday hours in time and attendance', async t => {
  const store = new Store(), sim = new SimulatorDriver({ tzOffsetMinutes: 120 } as any), host = { async driverFor(d: any) { if (!sim.isConnected()) await sim.connect(d); return sim; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), tna = new TnaService(svc), profiles = new ProfileService(svc);
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'oper', PW, 'operator');
  const server = createApi(svc, { auth, tna, profiles, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const boss = await login('boss'), oper = await login('oper');
  const call = async (m: string, p: string, body?: any, tok = boss) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  // the calendar
  const empty = (await call('GET', 'holidays')).json; assert.deepEqual([empty.holidays, empty.presets.map((p: any) => p.id)], [[], ['ZA']]);
  assert.deepEqual((await call('POST', 'holidays/preset', { country: 'ZA', year: 2026 })).json, { added: 13, skipped: 0 }); assert.deepEqual((await call('POST', 'holidays/preset', { country: 'ZA', year: 2026 })).json, { added: 0, skipped: 13 });
  assert.equal((await call('POST', 'holidays', { date: '2026-11-04', name: 'Local election day', tna: false })).status, 201);
  const founders = (await call('POST', 'holidays', { date: '2025-07-01', name: 'Founder\'s Day', yearly: true, access: false })).json;
  for (const [body, why] of [[{ date: '2026-12-25', name: 'Xmas' }, /2026-12-25 is already recorded as "Christmas Day"/], [{ date: '2026-02-30', name: 'x' }, /real date/], [{ date: '2026-05-05', name: '' }, /needs a name/], [{ date: '2026-05-05', name: 'x', access: false, tna: false }, /at least one/], [{ date: '2027-07-01', name: 'clash with yearly' }, /already recorded as "Founder's Day"/]] as const)
    assert.match((await call('POST', 'holidays', body)).json.error, why);
  assert.equal((await call('POST', 'holidays', { date: '2026-05-05', name: 'x' }, oper)).status, 403); assert.equal((await call('GET', 'holidays', undefined, oper)).status, 200);
  assert.deepEqual([svc.holidays.is(T, '2026-11-04', 'access'), svc.holidays.is(T, '2026-11-04', 'tna'), svc.holidays.is(T, '2027-07-01', 'tna'), svc.holidays.is(T, '2027-07-01', 'access'), svc.holidays.is(T, '2024-07-01', 'tna'), svc.holidays.nameOf(T, '2028-07-01')], [true, false, true, false, false, 'Founder\'s Day']);
  assert.deepEqual(svc.holidays.dates(T, 'tna', [2027]), ['2027-07-01']);
  // access: a schedule closed on public holidays, sent to the terminal with the dates
  const sc = (await call('POST', 'schedules', { name: 'Office', windows: [{ days: [1, 2, 3, 4, 5], start: '07:00', end: '18:00' }], onHoliday: 'closed' })).json;
  assert.match((await call('POST', 'schedules', { name: 'Half', windows: [], onHoliday: 'bands' })).json.error, /give the times for public holidays/);
  await call('POST', 'devices', { id: 'gate', name: 'Gate', vendor: 'simulator', host: 'x', areaId: 'office' }); const g = (await call('POST', 'groups', { name: 'Staff', areaIds: ['office'], scheduleId: sc.id })).json;
  const ann = (await call('POST', 'people', { firstName: 'Ann', lastName: 'Able', employeeNo: 'E1', accessGroupIds: [g.id] })).json; svc.addCredential(T, ann.id, { type: 'card', value: '1001' }); await svc.engine.runOnce();
  assert.ok(sim.schedules[0].calendar!.includes('2026-12-16'), 'the terminal holds the holiday dates');
  let last = ''; sim.onEvent(e => { last = e.type; });
  const swipe = (date: string) => { sim.presentCard('1001', at(date, '09:00').toISOString()); return last; };
  assert.deepEqual([swipe('2026-12-15'), swipe('2026-12-16'), swipe('2026-12-17')], ['access_granted', 'access_denied', 'access_granted'], 'Tuesday in, Day of Reconciliation out, Thursday in');
  // the calendar changes: the terminal is told
  const rec = (await call('GET', 'holidays')).json.holidays.find((h: any) => h.date === '2026-12-16'); await call('DELETE', 'holidays/' + rec.id); await svc.engine.runOnce(); assert.equal(swipe('2026-12-16'), 'access_granted');
  await call('POST', 'holidays', { date: '2026-12-16', name: 'Day of Reconciliation' }); await svc.engine.runOnce(); assert.equal(swipe('2026-12-16'), 'access_denied');
  // the access chart says what the schedule does on holidays
  const chart = (await call('GET', `profiles/chart?kind=group&id=${g.id}`)).json; assert.deepEqual([chart.groups[0].onHoliday, chart.publicHolidays.length, chart.publicHolidays.some((h: any) => h.name === 'Founder\'s Day')], ['closed', 14, false]);
  // time and attendance: hours on a calendar holiday are holiday hours; a day that counts for access only is an ordinary day
  const shift = (await call('POST', 'tna/shifts', { name: 'Day', start: '08:00', end: '17:00', breakMinutes: 60, days: [1, 2, 3, 4, 5] })).json; assert.equal((await call('PATCH', 'people/' + ann.id, { tna: true, shiftId: shift.id })).status, 200);
  const ev = (id: string, date: string, hhmm: string) => svc.ingestEvent(T, { deviceId: 'gate', deviceEventId: id, time: at(date, hhmm).toISOString(), type: 'access_granted', userId: ann.id } as any);
  ev('a', '2026-09-24', '08:00'); ev('b', '2026-09-24', '16:00'); ev('c', '2026-11-04', '08:00'); ev('d', '2026-11-04', '16:00'); ev('e', '2026-07-01', '08:00'); ev('f', '2026-07-01', '12:00');
  const day = (d: string) => tna.timesheet(T, d, d, undefined, Date.parse('2026-12-01')).find((r: any) => r.personId === ann.id)!;
  assert.deepEqual([day('2026-09-24').dayType, day('2026-09-24').holidayMin > 0, day('2026-11-04').dayType, day('2026-11-04').holidayMin, day('2026-07-01').dayType, day('2026-07-01').holidayMin], ['holiday', true, 'weekday', 0, 'holiday', 240]);
  assert.ok((store.auditLog(T, 100) as any[]).some(a => a.action === 'holiday.preset') && (store.auditLog(T, 100) as any[]).some(a => a.action === 'holiday.delete'));
});
