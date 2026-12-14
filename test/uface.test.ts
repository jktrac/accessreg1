import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { DriverRegistry } from '../src/drivers/driver.ts';
import { LocalDriverHost } from '../src/drivers/host.ts';
import { UfaceDriver, toDeviceId, fromDeviceId } from '../src/drivers/uface.ts';
import { FakeUface } from './fake-uface.ts';

const T = 't', PHOTO = Buffer.from('pretend this is a jpeg').toString('base64'), PHOTO2 = Buffer.from('a newer jpeg').toString('base64');

async function setup(password = 'pw12345678') {
  const fake = new FakeUface(), port = await fake.start();
  const registry = new DriverRegistry(); registry.register('uface', () => new UfaceDriver());
  const store = new Store(), svc = new AccessService(store, new LocalDriverHost(registry), [1]);
  svc.addDevice(T, { id: 'gate', name: 'Gate', vendor: 'uface', host: '127.0.0.1', port, direction: 'in', options: { password, timeoutMs: 2000 } });
  return { fake, store, svc };
}

test('ids survive the round trip to the terminal (which only accepts letters and digits)', () => {
  const id = '3f2b8c1e-9a4d-4e7b-8f10-2c5d6e7f8a9b';
  assert.match(toDeviceId(id), /^[0-9a-f]{32}$/);
  assert.equal(fromDeviceId(toDeviceId(id)), id);
  assert.equal(fromDeviceId('E1001'), 'E1001');
});

test('a person with a card and a photo is put on the terminal; an unchanged photo is not re-sent', async () => {
  const { fake, store, svc } = await setup();
  const p = svc.savePerson(T, { firstName: 'Thandi', lastName: 'Nkosi' });
  svc.addCredential(T, p.id, { type: 'card', value: '0004521' });
  svc.addCredential(T, p.id, { type: 'face', value: PHOTO });
  assert.deepEqual(await svc.engine.runOnce(), { ok: 2, failed: 0 });
  const onDevice = fake.people.get(toDeviceId(p.id));
  assert.deepEqual([onDevice.name, onDevice.idcardNum], ['Thandi Nkosi', '0004521']);
  assert.equal(fake.faces.size, 1);
  svc.savePerson(T, { ...p, firstName: 'Thandiwe' });           // rename only
  await svc.engine.runOnce();
  assert.equal(fake.people.get(toDeviceId(p.id)).name, 'Thandiwe Nkosi');
  assert.equal(fake.calls.filter(c => c === 'face/create').length, 1, 'photo sent once');
  const old = store.credentialsOf(T, p.id).find(c => c.type === 'face')!;
  svc.revokeCredential(T, p.id, old.id); svc.addCredential(T, p.id, { type: 'face', value: PHOTO2 });
  await svc.engine.runOnce();
  assert.deepEqual([...fake.faces.values()].map(f => f.imgBase64), [PHOTO2], 'old photo replaced');
  assert.deepEqual((await svc.deviceStatuses(T)).map(d => [d.online, d.error]), [[true, undefined]]);
  fake.stop();
});

test('a suspended or deleted person is removed from the terminal', async () => {
  const { fake, svc } = await setup();
  const a = svc.savePerson(T, { firstName: 'A', lastName: 'A' }), b = svc.savePerson(T, { firstName: 'B', lastName: 'B' });
  await svc.engine.runOnce(); assert.equal(fake.people.size, 2);
  svc.savePerson(T, { ...a, status: 'suspended' }); svc.deletePerson(T, b.id);
  assert.equal((await svc.engine.runOnce()).failed, 0);
  assert.equal(fake.people.size, 0);
  fake.stop();
});

test('a wrong terminal password fails clearly, keeps the change queued, and never leaks the password', async () => {
  const { fake, store, svc } = await setup('wrong-secret-pw');
  svc.savePerson(T, { firstName: 'A', lastName: 'A' });
  const r = await svc.engine.runOnce(); assert.equal(r.ok, 0); assert.ok(r.failed > 0);
  assert.ok(store.pending(T) > 0);
  const st = (await svc.deviceStatuses(T))[0];
  assert.equal(st.online, false); assert.match(st.error!, /password error/);
  assert.equal(JSON.stringify([st, store.auditLog(T), store.db.prepare('select last_error from outbox').all()]).includes('wrong-secret-pw'), false);
  fake.stop();
});

test('an unreachable terminal reports offline instead of hanging', async () => {
  const { fake, svc } = await setup(); fake.stop();
  const st = (await svc.deviceStatuses(T))[0];
  assert.equal(st.online, false); assert.match(st.error!, /unreachable/);
});

test('records are pulled from the terminal (faces and cards), mapped to our people, de-duplicated, and carry the reader direction', async () => {
  const { fake, store, svc } = await setup();
  const p = svc.savePerson(T, { firstName: 'Thandi', lastName: 'Nkosi' });
  const now = Date.now(), me = toDeviceId(p.id);
  fake.record(101, { personId: me, time: now - 3 * 3600_000, pass: true });                     // face, passed
  fake.record(102, { time: now - 2 * 3600_000 });                                                // unknown face
  fake.record(103, { time: now - 90 * 60_000, card: '3207779226' });                             // unknown card
  fake.record(104, { personId: me, time: now - 3600_000, pass: true, card: '0004521' });         // card, passed (what the real unit logged)
  fake.record(105, { personId: me, time: now - 30 * 60_000, pass: false, card: '0004521' });     // known person refused
  fake.records.push({ id: '106', personId: '', idcardNum: '', time: now - 20 * 60_000, isPass: false, type: 3, model: 5, path: '' }); // nobody attached
  fake.record(107, { personId: me, time: now + 30 * 86_400_000, pass: true });                   // terminal clock a month ahead
  fake.record(108, { personId: me, time: now - 30 * 86_400_000, pass: true });                   // older than the first look-back
  assert.equal(await svc.pollLogs(T, now), 5);
  const evs = store.events(T).reverse();
  assert.deepEqual(evs.map(e => [e.deviceEventId, e.type, e.userId ?? null, e.credentialType, e.direction, e.reason ?? null]), [
    ['101', 'access_granted', p.id, 'face', 'in', null], ['102', 'access_denied', null, 'face', 'in', 'not recognised'],
    ['103', 'access_denied', null, 'card', 'in', 'unknown card'], ['104', 'access_granted', p.id, 'card', 'in', null],
    ['105', 'access_denied', p.id, 'card', 'in', 'refused by terminal (code 2)']]);
  assert.equal(await svc.pollLogs(T, now), 0, 'second poll adds nothing');
  fake.record(109, { personId: me, time: now - 60_000, pass: true, card: '0004521' });
  assert.equal(await svc.pollLogs(T, now), 1, 'only the new record');
  fake.stop();
});

test("the terminal's clock zone is learnt from its records, and nothing is missed whichever zone it is in", async () => {
  for (const zone of [480, 120, -600, 840]) {
    const { fake, store, svc } = await setup(); fake.clockOffset = zone;
    const now = Date.now();
    fake.record(1, { time: now - 5 * 60_000 }); fake.record(2, { time: now - 60_000, card: '1' });
    assert.equal(await svc.pollLogs(T, now), 2, `zone ${zone}: first poll`);
    const drv = await svc.host.driverFor(store.listDevices(T)[0]) as any;
    assert.equal(drv.clockOffsetMinutes, zone);
    fake.record(3, { time: now - 1000, card: '1' });
    assert.equal(await svc.pollLogs(T, now), 1, `zone ${zone}: later poll`);
    fake.stop();
  }
});

test('all pages are fetched even when the terminal returns fewer rows per page than asked', async () => {
  const { fake, svc } = await setup(); fake.maxPage = 20;
  const now = Date.now();
  for (let i = 0; i < 450; i++) fake.record(i + 1, { time: now - (500 - i) * 1000, card: '9' });
  assert.equal(await svc.pollLogs(T, now), 450);
  fake.stop();
});

test('older firmware without the combined record call falls back to the face-only call, and a failing log is reported', async () => {
  const { fake, svc } = await setup();
  const real = fake.server.listeners('request')[0] as any;
  fake.server.removeAllListeners('request');
  fake.server.on('request', (req: any, res: any) => req.url.startsWith('/newFindRecords') ? (res.writeHead(404), res.end()) : real(req, res));
  const now = Date.now(); fake.record(1, { time: now - 60_000 });
  assert.equal(await svc.pollLogs(T, now), 1);
  fake.password = 'changed-on-terminal';
  await svc.pollLogs(T, now);
  assert.match(svc.logErrors.get(`${T}/gate`) ?? '', /password error/);
  fake.stop();
});

test('the door can be opened remotely', async () => {
  const { fake, svc } = await setup();
  await svc.openDoor(T, 'gate', 'admin'); assert.equal(fake.doorOpened, 1);
  fake.stop();
});

test('the sync status says why a terminal refused a change', async () => {
  const { fake, store, svc } = await setup('wrong-secret-pw');
  svc.savePerson(T, { firstName: 'A', lastName: 'A' });
  await svc.engine.runOnce();
  const f = store.failing(T);
  assert.ok(f.length > 0); assert.match(f[0].lastError, /password error/);
  fake.stop();
});

test('a face can be enrolled at the terminal; that photo survives syncs until a photo is added in the app', async () => {
  const { fake, store, svc } = await setup();
  const p = svc.savePerson(T, { firstName: 'Thandi', lastName: 'Nkosi' });
  await assert.rejects(svc.startFaceCapture(T, p.id, 'gate'), /not on the terminal yet/);
  await svc.engine.runOnce();
  assert.deepEqual(await svc.startFaceCapture(T, p.id, 'gate', 'adm'), { started: true, device: 'Gate' });
  assert.deepEqual(await svc.faceCaptureStatus(T, p.id, 'gate'), { done: false });
  fake.lookAtTerminal();
  assert.deepEqual(await svc.faceCaptureStatus(T, p.id, 'gate', 'adm'), { done: true, device: 'Gate' });
  assert.deepEqual([store.getPerson(T, p.id)!.keepTerminalPhotos, store.getPerson(T, p.id)!.terminalFaces], [true, ['gate']]);
  await assert.rejects(svc.faceCaptureStatus(T, p.id, 'gate'), /no face enrolment is in progress/);
  svc.savePerson(T, { ...store.getPerson(T, p.id)!, firstName: 'Thandiwe' });     // any later change re-syncs the person
  svc.addCredential(T, p.id, { type: 'card', value: '0004521' });
  assert.equal((await svc.engine.runOnce()).failed, 0);
  assert.deepEqual([...fake.faces.values()].map(f => f.imgBase64), ['taken-by-terminal'], 'the terminal photo is still there');
  svc.addCredential(T, p.id, { type: 'face', value: PHOTO });                       // a photo from the app takes over
  await svc.engine.runOnce();
  assert.deepEqual([...fake.faces.values()].map(f => f.imgBase64), [PHOTO]);
  assert.equal(store.getPerson(T, p.id)!.terminalFaces, undefined);
  assert.ok(JSON.stringify(store.auditLog(T)).includes('face.captured_at_terminal'));
  const sus = svc.savePerson(T, { firstName: 'Sue', lastName: 'S', status: 'suspended' });
  await assert.rejects(svc.startFaceCapture(T, sus.id, 'gate'), /not active/);
  fake.stop();
});

test("the terminal's clock and time zone can be set, a wrong zone is flagged, and events are still read correctly afterwards", async () => {
  const { fake, store, svc } = await setup();
  const now = Date.now();
  fake.record(1, { time: now - 60_000 });                              // the terminal is on China time, as the real unit was
  await svc.pollLogs(T, now);
  let st = (await svc.deviceStatuses(T))[0] as any;
  assert.deepEqual([st.clockOffsetMinutes, st.canSetClock], [480, true]);
  await assert.rejects(svc.setDeviceClock(T, 'gate', 'Mars/Olympus'), /time zone must be a name/);
  await assert.rejects(svc.setDeviceClock(T, 'gate', '../etc'), /time zone must be a name/);
  assert.deepEqual(await svc.setDeviceClock(T, 'gate', 'Africa/Johannesburg', 'adm'), { ok: true, timeZone: 'Africa/Johannesburg', offsetMinutes: 120 });
  assert.equal(fake.timeZone, 'Africa/Johannesburg'); assert.ok(Math.abs(fake.timeSet - Date.now()) < 5000);
  assert.equal(store.listDevices(T)[0].timeZone, 'Africa/Johannesburg');
  // Nobody has used the terminal since: its old records, with photo paths in the old zone, must not bring the old zone back
  await svc.pollLogs(T, Date.now()); (svc as any).statusCache.clear();
  st = (await svc.deviceStatuses(T))[0] as any;
  assert.deepEqual([st.clockOffsetMinutes, st.clockWrong], [120, false], 'old records do not overrule the zone that was just set');
  { const again = new UfaceDriver(); await again.connect(store.listDevices(T)[0]); await again.pullLogs(new Date(now - 3_600_000).toISOString()); assert.equal(again.clockOffsetMinutes, 120, 'nor after a restart'); }
  fake.record(2, { time: Date.now() - 1000, card: '77' });             // records made after the change, in the new zone
  fake.record(3, { time: Date.now() - 500 });
  assert.equal(await svc.pollLogs(T, Date.now()), 2, 'nothing is missed across the zone change');
  st = (await svc.deviceStatuses(T))[0] as any;
  assert.deepEqual([st.clockOffsetMinutes, st.clockWrong, st.timeZone], [120, false, 'Africa/Johannesburg']);
  fake.clockOffset = 480; fake.timeSet = 0;                              // someone resets the terminal: the periodic sync puts it right
  assert.equal(await svc.syncClocks(T), 1); assert.equal(fake.clockOffset, 120); assert.ok(fake.timeSet > 0);
  assert.ok(JSON.stringify(store.auditLog(T)).includes('device.clock_set'));
  fake.stop();
});

test('device status lists what is wrong with a terminal in plain words', async () => {
  const { fake, svc } = await setup();
  assert.deepEqual((await svc.deviceStatuses(T))[0].issues, []);
  fake.record(1, { time: Date.now() - 60_000 }); await svc.pollLogs(T);
  await svc.setDeviceClock(T, 'gate', 'Africa/Johannesburg'); fake.clockOffset = 480; fake.record(2, { time: Date.now() - 1000 }); await svc.pollLogs(T);
  assert.match((await svc.deviceStatuses(T))[0].issues![0], /Its clock is on UTC\+8, expected UTC\+2/);
  fake.people.set('x1', { id: 'x1', name: 'Other', idcardNum: '42' });
  const p = svc.savePerson(T, { firstName: 'A', lastName: 'B' }); svc.addCredential(T, p.id, { type: 'card', value: '42' }); await svc.engine.runOnce();
  assert.ok((await svc.deviceStatuses(T))[0].issues!.some(i => /1 change not accepted by the terminal/.test(i)));
  fake.password = 'changed'; await svc.pollLogs(T);
  const st = (await svc.deviceStatuses(T))[0];
  assert.equal(st.online, false); assert.match(st.issues![0], /^Password error/); assert.ok(st.issues!.some(i => /event log could not be read/.test(i)));
  fake.stop();
});

test('PINs: generated once, unique, sent to the terminal, cleared when removed, and a terminal that refuses PINs still gets the person', async () => {
  const { fake, store, svc } = await setup();
  const a = svc.savePerson(T, { firstName: 'Ann', lastName: 'A' }), b = svc.savePerson(T, { firstName: 'Bob', lastName: 'B' });
  svc.addCredential(T, a.id, { type: 'card', value: '1001' });
  const { pin } = svc.newPin(T, a.id, 'adm');
  assert.match(pin, /^\d{6}$/);
  assert.throws(() => svc.addCredential(T, b.id, { type: 'pin', value: pin }), /choose a different PIN/);
  assert.throws(() => svc.addCredential(T, b.id, { type: 'pin', value: '12' }), /4 to 8 digits/);
  assert.equal(JSON.stringify(store.auditLog(T)).includes(pin), false, 'the PIN is not in the audit trail');
  assert.equal(JSON.stringify(svc.listPeople(T)).includes(pin), false, 'nor in the people list');
  await svc.engine.runOnce();
  let onDev = fake.people.get(toDeviceId(a.id));
  assert.deepEqual([onDev.password, onDev.passwordPermission, onDev.idcardNum], [pin, 2, '1001']);
  assert.equal(fake.people.get(toDeviceId(b.id)).password, '', 'people without a PIN are sent as before');
  const second = svc.newPin(T, a.id).pin;                                   // a new PIN replaces the old one
  assert.equal(store.credentialsOf(T, a.id).filter(c => c.type === 'pin' && !c.revokedAt).length, 1);
  await svc.engine.runOnce(); assert.equal(fake.people.get(toDeviceId(a.id)).password, second);
  assert.deepEqual(svc.removePin(T, a.id), { removed: 1 });
  await svc.engine.runOnce(); onDev = fake.people.get(toDeviceId(a.id));
  assert.deepEqual([onDev.password, onDev.passwordPermission, onDev.idcardNum], ['', 1, '1001']);
  // a terminal whose mode refuses PINs
  fake.pinMode = false; svc.newPin(T, b.id);
  assert.deepEqual(await svc.engine.runOnce(), { ok: 1, failed: 0 });
  assert.equal(fake.people.get(toDeviceId(b.id)).password, '');
  assert.ok(svc.engine.warnings.some(w => w.personId === b.id && /not set up to accept PINs/.test(w.message)));
  fake.pinMode = true; svc.savePerson(T, { ...store.getPerson(T, b.id)!, firstName: 'Bobby' }); await svc.engine.runOnce();
  assert.equal(svc.engine.warnings.some(w => w.personId === b.id && /PINs/.test(w.message)), false, 'the warning clears once the terminal takes the PIN');
  assert.match(fake.people.get(toDeviceId(b.id)).password, /^\d{6}$/);
  fake.stop();
});

test('schedules on a uFace terminal: with "Enforce schedules" ticked, each person is sent their time windows for today, and again when the day changes', async () => {
  const { todaysBands, fitBands } = await import('../src/schedule.ts');
  // the sums first: Wednesday with a day band and the tail of Tuesday's night band; a holiday; more bands than the terminal holds
  const sc = (windows: any[], holidays: string[] = []) => ({ id: 's', tenantId: T, name: 's', windows, holidays }) as any;
  const wed = new Date('2027-03-10T08:00:00Z');                           // Wednesday 10:00 at the site (UTC+2)
  assert.deepEqual(todaysBands([sc([{ days: [1, 2, 3, 4, 5], start: '06:00', end: '14:00' }])], wed, 120), [[360, 840]]);
  assert.deepEqual(todaysBands([sc([{ days: [2, 3], start: '22:00', end: '06:00' }])], wed, 120), [[0, 360], [1320, 1440]], 'the end of Tuesday night and the start of Wednesday night');
  assert.deepEqual(todaysBands([sc([{ days: [3], start: '06:00', end: '14:00' }], ['2027-03-10'])], wed, 120), [], 'a holiday: no time today');
  assert.equal(todaysBands([sc([{ days: [3], start: '06:00', end: '14:00' }]), undefined], wed, 120), null, 'one group without a schedule: no restriction');
  assert.deepEqual(todaysBands([sc([{ days: [3], start: '06:00', end: '10:00' }]), sc([{ days: [3], start: '09:00', end: '12:00' }])], wed, 120), [[360, 720]], 'two groups: allowed during either');
  assert.deepEqual(fitBands([[60, 120], [180, 240], [250, 300], [600, 660], [900, 960]], 3), { bands: [[60, 300], [600, 660], [900, 960]], widened: true }); assert.deepEqual(fitBands([[60, 120]], 3), { bands: [[60, 120]], widened: false });

  const { fake, store, svc } = await setup(), dev = store.listDevices(T)[0]; try {
  const day = svc.saveSchedule(T, { name: 'Days', windows: [0, 1, 2, 3, 4, 5, 6].map(d => ({ days: [d], start: d % 2 ? '06:00' : '07:00', end: '14:00' })) });
  const g = svc.saveGroup(T, { name: 'Shift', areaIds: dev.areaId ? [dev.areaId] : [], scheduleId: day.id }), free = svc.saveGroup(T, { name: 'Always', areaIds: dev.areaId ? [dev.areaId] : [] });
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', accessGroupIds: [g.id] }), bob = svc.savePerson(T, { firstName: 'Bob', lastName: 'Baker', accessGroupIds: [g.id, free.id] });
  const now = Date.parse('2027-03-10T08:00:00Z');                           // a Wednesday (day 3: 06:00)
  await svc.engine.runOnce(now); assert.equal(fake.passtimes.size, 0, 'nothing is sent until the terminal is ticked, so a terminal in use is not changed by an upgrade');
  svc.updateDevice(T, dev.id, { enforceSchedules: true }, 'boss'); await new Promise(r => setTimeout(r, 5)); await svc.engine.runOnce(now);
  assert.deepEqual([fake.passtimes.get(toDeviceId(ann.id)), fake.passtimes.has(toDeviceId(bob.id))], ['06:00:00,14:00:00', false], 'Ann: today\'s window. Bob also has a group with no schedule: no restriction.');
  // the next morning (Thursday: 07:00) the terminal is told again
  const next = Date.parse('2027-03-10T22:01:00Z'); assert.ok(svc.engine.newDay(next) > 0); assert.equal(svc.engine.newDay(next + 60_000), 0, 'once a day'); await svc.engine.runOnce(next);
  assert.equal(fake.passtimes.get(toDeviceId(ann.id)), '07:00:00,14:00:00');
  // a holiday today: one second of access, which is none
  svc.saveSchedule(T, { ...day, holidays: ['2027-03-11'] }); await svc.engine.runOnce(next); assert.equal(fake.passtimes.get(toDeviceId(ann.id)), '00:00:00,00:00:01');
  // Ann is given the unrestricted group: her windows are taken off the terminal
  svc.savePerson(T, { ...store.getPerson(T, ann.id)!, accessGroupIds: [g.id, free.id] }); await svc.engine.runOnce(next); assert.equal(fake.passtimes.has(toDeviceId(ann.id)), false);
  // a firmware that refuses time windows: the person stays on the terminal, and the sync screen says they are not restricted
  fake.noPasstime = true; const cat = svc.savePerson(T, { firstName: 'Cat', lastName: 'Cole', accessGroupIds: [g.id] }); await svc.engine.runOnce(next);
  assert.ok(fake.people.has(toDeviceId(cat.id))); assert.ok(svc.engine.warnings.some(w => w.personId === cat.id && /refused the time windows for today/.test(w.message)));
  } finally { fake.stop(); }
});
