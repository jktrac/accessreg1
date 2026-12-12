import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService, HttpError } from '../src/service.ts';
import { VisitService } from '../src/visits.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', KEY = 'test-secret-key-0123456789';
const H = 3_600_000;
function setup() {
  const store = new Store();
  const sims: Record<string, SimulatorDriver> = {};
  const host = { async driverFor(d: { id: string }) { const s = (sims[d.id] ??= new SimulatorDriver()); if (!s.isConnected()) await s.connect(d as any); return s; } };
  const svc = new AccessService(store, host as any, [1]);
  const visits = new VisitService(svc, KEY);
  const grp = svc.saveGroup(T, { name: 'Visitors', areaIds: ['lobby'] });
  visits.setVisitorGroup(T, grp.id);
  svc.addDevice(T, { id: 'lobby', name: 'Lobby', vendor: 'simulator', host: 'h', areaId: 'lobby' });
  const host1 = svc.savePerson(T, { firstName: 'Hannah', lastName: 'Host', email: 'hannah@example.com', canHost: true });
  const now = Date.parse('2026-11-02T08:00:00Z');
  const win = { expectedFrom: new Date(now + H).toISOString(), expectedTo: new Date(now + 5 * H).toISOString() };
  const base = { firstName: 'Vic', lastName: 'Visitor', hostPersonId: host1.id, purpose: 'Meeting', ...win };
  // the engine uses this clock for expiry decisions too, so tests pass the simulated time
  const sync = (at = now + 2 * H) => svc.engine.runOnce(at);
  return { store, svc, visits, sims, host1, now, base, sync };
}

test('invite creates an inactive visitor: nothing is granted before check-in', async () => {
  const { visits, svc, sims, sync, base, now } = setup();
  const { visit, pass } = visits.invite(T, base, 'rec', now);
  await sync();
  assert.equal(visit.status, 'invited');
  assert.equal(svc.store.getPerson(T, visit.personId!)!.status, 'inactive');
  assert.equal(sims.lobby.users.get(visit.personId!)!.blocked, true);
  assert.ok(visits.verifyPass(pass, now + 1.5 * H).valid);
});

test('check-in activates access with QR (and optional card); swipe works; check-out ends it', async () => {
  const { visits, svc, sims, sync, base, now } = setup();
  const { visit, pass } = visits.invite(T, base, 'rec', now);
  visits.checkIn(T, visit.id, { cardNumber: 'TEMP-9' }, 'rec', now + 1.5 * H);
  await sync();
  const d = sims.lobby; const seen: string[] = []; d.onEvent(e => seen.push(e.type));
  const at = new Date(now + 2 * H).toISOString();
  d.presentQr(pass, at); d.presentCard('TEMP-9', at);
  assert.deepEqual(seen, ['access_granted', 'access_granted']);
  visits.checkOut(T, visit.id, 'rec', now + 3 * H);
  await sync();
  d.presentQr(pass, at); d.presentCard('TEMP-9', at);
  assert.deepEqual(seen.slice(2), ['access_denied', 'access_denied']);
  assert.equal(svc.store.getPerson(T, visit.personId!)!.status, 'inactive');
  assert.deepEqual(svc.store.credentialsOf(T, visit.personId!).filter(c => !c.revokedAt), []);
});

test('check-in window rules and state machine', () => {
  const { visits, base, now } = setup();
  const { visit } = visits.invite(T, base, 'rec', now);
  assert.throws(() => visits.checkIn(T, visit.id, {}, 'rec', now), /too early/);
  assert.throws(() => visits.checkOut(T, visit.id, 'rec', now), /visit is invited/);
  visits.checkIn(T, visit.id, {}, 'rec', now + 2 * H);
  assert.throws(() => visits.checkIn(T, visit.id, {}, 'rec', now + 2 * H), /visit is checked_in/);
  assert.throws(() => visits.cancel(T, visit.id), /visit is checked_in/);
  const late = visits.invite(T, base, 'rec', now).visit;
  assert.throws(() => visits.checkIn(T, late.id, {}, 'rec', now + 6 * H), /window has passed/);
});

test('invite validation: host, dates, length, group configured', () => {
  const { visits, svc, base, now } = setup();
  assert.throws(() => visits.invite(T, { ...base, hostPersonId: 'nope' }, 'x', now), /host was not found/);
  assert.throws(() => visits.invite(T, { ...base, expectedTo: base.expectedFrom }, 'x', now), /end after/);
  assert.throws(() => visits.invite(T, { ...base, expectedTo: new Date(now + 20 * 24 * H).toISOString() }, 'x', now), /14 days/);
  assert.throws(() => visits.invite(T, { ...base, expectedFrom: 'garbage' }, 'x', now), /ISO/);
  const other = new VisitService(svc, KEY);
  assert.throws(() => other.invite('fresh-tenant', base, 'x', now), HttpError);
  assert.throws(() => visits.invite(T, { ...base, kind: 'employee' as any }, 'x', now), /kind/);
});

test('blacklist: blocks new invites, ID number is never stored, existing visits are denied', async () => {
  const { visits, svc, store, base, now, sync, sims } = setup();
  const a = visits.invite(T, { ...base, idNumber: '8001015009087' }, 'rec', now);
  const dump = JSON.stringify(store.db.prepare('select json from person').all()) + JSON.stringify(store.db.prepare('select json from visit').all());
  assert.ok(!dump.includes('8001015009087')); assert.ok(dump.includes('9087'));
  visits.addBlacklist(T, '800101 5009 087', 'trespass', 'admin');       // different formatting, same ID
  assert.equal(store.listVisits(T).find((v: any) => v.id === a.visit.id).status, 'denied');
  assert.equal(svc.store.getPerson(T, a.visit.personId!)!.status, 'blacklist');
  assert.throws(() => visits.invite(T, { ...base, idNumber: '8001015009087' }, 'rec', now), /blacklist/);
  assert.ok(!JSON.stringify(store.listBlacklist(T)).includes('hash'));
  const other = visits.invite(T, { ...base, idNumber: '9999999999999' }, 'rec', now);   // unrelated visitor unaffected
  visits.checkIn(T, other.visit.id, {}, 'rec', now + 2 * H); await sync();
  assert.equal(sims.lobby.users.get(other.visit.personId!)!.blocked, false);
});

test('blacklist is per tenant', () => {
  const { visits, svc, base, now } = setup();
  visits.addBlacklist(T, '8001015009087', 'x');
  const g = svc.saveGroup('t2', { name: 'V' }); visits.setVisitorGroup('t2', g.id);
  const h = svc.savePerson('t2', { firstName: 'H', lastName: 'H', email: 'h@example.com', canHost: true });
  assert.doesNotThrow(() => visits.invite('t2', { ...base, hostPersonId: h.id, idNumber: '8001015009087' }, 'x', now));
});

test('contractor with an expired permit is denied at check-in and left with no access', async () => {
  const { visits, svc, base, now, sync, sims } = setup();
  const ok = visits.invite(T, { ...base, kind: 'contractor', permits: [{ type: 'Working at heights', expiresAt: new Date(now + 90 * 24 * H).toISOString() }] }, 'rec', now);
  visits.checkIn(T, ok.visit.id, {}, 'rec', now + 2 * H);
  const bad = visits.invite(T, { ...base, kind: 'contractor', permits: [{ type: 'Medical', expiresAt: new Date(now - 24 * H).toISOString() }] }, 'rec', now);
  assert.throws(() => visits.checkIn(T, bad.visit.id, {}, 'rec', now + 2 * H), /permit "Medical" has expired/);
  assert.equal(visits.list(T).find(v => v.id === bad.visit.id)!.status, 'denied');
  await sync();
  assert.equal(sims.lobby.users.get(bad.visit.personId!)!.blocked, true);
  const exp = visits.permitsExpiring(T, 120, now);
  assert.deepEqual(exp.map(e => [e.type, e.expired]), [['Medical', true], ['Working at heights', false]]);
});

test('QR pass: tampering, wrong tenant, expiry and cancelled visits are all rejected', () => {
  const { visits, base, now } = setup();
  const { visit, pass } = visits.invite(T, base, 'rec', now);
  const [p, s] = pass.split('.');
  assert.equal(visits.verifyPass(pass, now + 2 * H).valid, true);
  assert.equal(visits.verifyPass(p + '.' + s.slice(0, -2) + 'AA', now + 2 * H).reason, 'bad signature');
  const forged = Buffer.from(JSON.stringify({ v: visit.id, t: T, e: now + 999 * H })).toString('base64url');
  assert.equal(visits.verifyPass(forged + '.' + s, now + 2 * H).valid, false);
  assert.equal(visits.verifyPass('garbage', now).valid, false);
  assert.equal(visits.verifyPass(pass, now + 10 * H).reason, 'expired');
  assert.equal(visits.verifyPass(pass, now).reason, 'too early');
  visits.cancel(T, visit.id);
  assert.equal(visits.verifyPass(pass, now + 2 * H).reason, 'cancelled');
  assert.equal(new VisitService((visits as any).svc, 'a-different-secret-key-xx').verifyPass(pass, now + 2 * H).valid, false);
});

test('expiry job: lapsed invites expire, no-shows are cleaned up, overstayers are flagged and cut off', async () => {
  const { visits, svc, base, now, sync, sims } = setup();
  const noShow = visits.invite(T, base, 'rec', now).visit;
  const stayed = visits.invite(T, base, 'rec', now).visit;
  visits.checkIn(T, stayed.id, {}, 'rec', now + 2 * H);
  assert.equal(visits.expire(T, now + 4 * H), 0);
  assert.equal(visits.expire(T, now + 6 * H), 2);
  const by = (id: string) => visits.list(T).find(v => v.id === id)!;
  assert.equal(by(noShow.id).status, 'expired'); assert.equal(by(stayed.id).overstay, true);
  await sync();
  assert.equal(sims.lobby.users.get(stayed.personId!)!.blocked, true);
  assert.ok(svc.store.listNotifications(T).some((n: any) => n.kind === 'overstay'));
});

test('host is notified on arrival; invites are recorded', () => {
  const { visits, svc, base, now } = setup();
  const { visit } = visits.invite(T, { ...base, email: 'vic@example.com' }, 'rec', now);
  visits.checkIn(T, visit.id, {}, 'rec', now + 2 * H);
  const n = svc.store.listNotifications(T);
  assert.ok(n.some((x: any) => x.kind === 'invite' && x.toEmail === 'vic@example.com'));
  assert.ok(n.some((x: any) => x.kind === 'arrived' && x.toEmail === 'hannah@example.com'));
});

test('POPIA purge: old finished visits are anonymised and the visitor record is deleted; live visits are kept', async () => {
  const { visits, svc, store, base, now, sync, sims } = setup();
  const old = visits.invite(T, { ...base, email: 'old@example.com', phone: '0820000000' }, 'rec', now);
  visits.checkIn(T, old.visit.id, {}, 'rec', now + 2 * H); visits.checkOut(T, old.visit.id, 'rec', now + 3 * H);
  const live = visits.invite(T, { ...base, expectedFrom: new Date(now + 100 * 24 * H).toISOString(), expectedTo: new Date(now + 100 * 24 * H + 3 * H).toISOString() }, 'rec', now);
  await sync();
  assert.equal(visits.purge(T, 30, 'admin', now + 60 * 24 * H), 1);
  await sync();
  assert.equal(svc.store.getPerson(T, old.visit.personId!), undefined);
  assert.ok(!sims.lobby.users.has(old.visit.personId!));
  const rec = visits.list(T).find(v => v.id === old.visit.id)!;
  assert.equal(rec.visitorName, 'Anonymised'); assert.equal(rec.personId, undefined);
  const purgedRow = JSON.stringify(store.getVisit(T, old.visit.id));
  assert.ok(!purgedRow.includes('Vic') && !purgedRow.includes('old@example.com'));
  assert.ok(JSON.stringify(store.getVisit(T, live.visit.id)).includes('Vic')); // the live visit is untouched
  assert.ok(svc.store.getPerson(T, live.visit.personId!));
  assert.throws(() => visits.purge(T, 0), /at least 1/);
});

test('expiry sweep: a person whose expiry passes is blocked on every device without anyone editing them', async () => {
  const { svc, sims, now } = setup();
  const p = svc.savePerson(T, { firstName: 'Temp', lastName: 'Worker', accessGroupIds: [svc.store.listGroups(T)[0].id], expiresAt: new Date(now + 3 * H).toISOString() });
  svc.addCredential(T, p.id, { type: 'card', value: 'EXP-1' });
  await svc.engine.runOnce(now);
  assert.equal(sims.lobby.users.get(p.id)!.blocked, false);
  assert.equal(svc.sweepExpiries(T, now + 2 * H), 0);       // not expired yet
  assert.equal(svc.sweepExpiries(T, now + 4 * H), 1);       // expired: re-push queued once
  assert.equal(svc.sweepExpiries(T, now + 5 * H), 0);       // and not again
  await svc.engine.runOnce(now + 4 * H);
  assert.equal(sims.lobby.users.get(p.id)!.blocked, true);
  svc.savePerson(T, { id: p.id, firstName: 'Temp', lastName: 'Worker', expiresAt: new Date(now + 40 * H).toISOString() }); // extending resets the sweep
  assert.equal(svc.store.getPerson(T, p.id)!.expiryHandled, undefined);
});
