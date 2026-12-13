import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ProfileService, weekOf } from '../src/profiles.ts';
import { eligible } from '../src/sync/engine.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', PW = 'Correct-Horse-Battery-9', DAY = 86_400_000;
function world() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), profiles = new ProfileService(svc);
  const gate = svc.addDevice(T, { id: 'gate', name: 'Main gate', vendor: 'simulator', host: 'h1', areaId: 'yard', direction: 'in' }), plant = svc.addDevice(T, { id: 'plant', name: 'Plant door', vendor: 'simulator', host: 'h2', areaId: 'plant', direction: 'in' }), lab = svc.addDevice(T, { id: 'lab', name: 'Lab door', vendor: 'simulator', host: 'h3', areaId: 'lab', direction: 'in' });
  const day = svc.saveSchedule(T, { name: 'Day shift', windows: [{ days: [1, 2, 3, 4, 5], start: '06:00', end: '14:00' }], holidays: ['2027-12-25'] }), night = svc.saveSchedule(T, { name: 'Night shift', windows: [{ days: [1, 2, 3, 4, 5], start: '22:00', end: '06:00' }] });
  const gYard = svc.saveGroup(T, { name: 'Yard always', areaIds: ['yard'] }), gDay = svc.saveGroup(T, { name: 'Plant days', areaIds: ['plant'], scheduleId: day.id }), gNight = svc.saveGroup(T, { name: 'Plant nights', areaIds: ['plant'], scheduleId: night.id }), gLab = svc.saveGroup(T, { name: 'Lab days', areaIds: ['lab'], scheduleId: day.id });
  return { store, svc, profiles, gate, plant, lab, day, night, gYard, gDay, gNight, gLab };
}
const sorted = (x: string[]) => [...x].sort();

test('access profiles: a named set of groups; a person has their own groups plus the profile\'s, and a change to the profile reaches everyone who has it', () => {
  const { svc, store, gate, plant, lab, gYard, gDay, gNight, gLab } = world(), groups = () => store.listGroups(T), has = (id: string) => sorted(store.getPerson(T, id)!.accessGroupIds);
  for (const [bad, why] of [[{ name: '', groupIds: [gYard.id] }, /give the access profile a name/], [{ name: 'X', groupIds: [] }, /at least one access group/], [{ name: 'X', groupIds: ['nope'] }, /from the list/]] as const) assert.throws(() => svc.saveProfile(T, bad), why);
  const dayP = svc.saveProfile(T, { name: 'Day worker', groupIds: [gYard.id, gDay.id] }, 'boss'); assert.throws(() => svc.saveProfile(T, { name: 'day WORKER', groupIds: [gYard.id] }), /already an access profile called/);
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', accessGroupIds: [gLab.id] });
  const a1 = svc.setPersonProfile(T, ann.id, dayP.id, 'boss'); assert.deepEqual([sorted(a1.accessGroupIds), a1.ownGroupIds, a1.profileId], [sorted([gLab.id, gYard.id, gDay.id]), [gLab.id], dayP.id]);
  assert.deepEqual([gate, plant, lab].map(d => eligible(a1, d, groups())), [true, true, true]);
  // an ordinary save of the person (status, say) keeps both; the form sending back only her own groups keeps the profile's
  svc.savePerson(T, { ...store.getPerson(T, ann.id)!, department: 'Stores' }); assert.deepEqual(has(ann.id), sorted([gLab.id, gYard.id, gDay.id]));
  const viaForm = svc.savePerson(T, { ...store.getPerson(T, ann.id)!, accessGroupIds: [] }); assert.deepEqual([viaForm.ownGroupIds, sorted(viaForm.accessGroupIds)], [[], sorted([gYard.id, gDay.id])], 'her own lab group is taken away; the profile stays');
  svc.savePerson(T, { ...store.getPerson(T, ann.id)!, accessGroupIds: [gLab.id] }); assert.deepEqual(has(ann.id), sorted([gLab.id, gYard.id, gDay.id]));
  // the profile changes: night instead of day. Ann follows; her own group is untouched.
  svc.saveProfile(T, { id: dayP.id, name: 'Day worker', groupIds: [gYard.id, gNight.id] }, 'boss'); assert.deepEqual(has(ann.id), sorted([gLab.id, gYard.id, gNight.id]));
  // clone: a copy under a new name, to change from there; the original and its people are untouched
  const copy = svc.cloneProfile(T, dayP.id, 'Night worker', 'boss'); assert.deepEqual([copy.name, sorted(copy.groupIds), copy.id !== dayP.id], ['Night worker', sorted([gYard.id, gNight.id]), true]);
  assert.throws(() => svc.cloneProfile(T, dayP.id, 'Night worker'), /already an access profile/); assert.throws(() => svc.cloneProfile(T, dayP.id, ' '), /give the access profile a name/);
  const g2 = svc.cloneGroup(T, gDay.id, 'Plant days (contractors)', 'boss'); assert.deepEqual([g2.name, g2.areaIds, g2.scheduleId, g2.id !== gDay.id], ['Plant days (contractors)', ['plant'], gDay.scheduleId, true]);
  assert.throws(() => svc.cloneGroup(T, gDay.id, 'plant DAYS'), /already an access group called/); assert.throws(() => svc.cloneGroup(T, 'nope', 'X'), /not found/);
  svc.saveGroup(T, { id: g2.id, name: 'Plant days (contractors)', areaIds: ['plant', 'yard'], scheduleId: gDay.scheduleId }); assert.deepEqual(store.listGroups(T).find(g => g.id === gDay.id)!.areaIds, ['plant'], 'editing the copy leaves the original');
  // a group that is deleted leaves the profiles and the people; a profile that is deleted leaves the people their own groups
  svc.deleteGroup(T, gNight.id); assert.deepEqual([svc.listProfiles(T).map(x => x.groupIds.length), has(ann.id)], [[1, 1], sorted([gLab.id, gYard.id])]);
  assert.deepEqual([svc.deleteProfile(T, dayP.id, 'boss'), has(ann.id), store.getPerson(T, ann.id)!.profileId], [{ people: 1 }, [gLab.id], undefined]);
  assert.throws(() => svc.setPersonProfile(T, ann.id, dayP.id), /unknown access profile/);
  assert.ok(['profile.create', 'profile.update', 'profile.clone', 'group.clone', 'profile.delete', 'person.profile'].every(a => (store.auditLog(T, 500) as any[]).some(x => x.action === a)));
  // a person who never had a profile is exactly as before
  const bob = svc.savePerson(T, { firstName: 'Bob', lastName: 'Baker', accessGroupIds: [gYard.id] }); assert.deepEqual([bob.accessGroupIds, bob.ownGroupIds], [[gYard.id], undefined]);
});

test('profile roster: a person\'s profile changes on set dates, for shift work, and a profile set by hand afterwards is left alone', () => {
  const { svc, store, profiles, gYard, gDay, gNight } = world(), t0 = Date.parse('2027-03-01T07:00:00Z');   // Monday 09:00 at the site
  const dayP = svc.saveProfile(T, { name: 'Day worker', groupIds: [gYard.id, gDay.id] }), nightP = svc.saveProfile(T, { name: 'Night worker', groupIds: [gYard.id, gNight.id] });
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', employeeNo: 'E7', department: 'Plant' }), bob = svc.savePerson(T, { firstName: 'Bob', lastName: 'Baker', department: 'Plant' }), vis = svc.savePerson(T, { firstName: 'V', lastName: 'Isitor', kind: 'visitor' });
  const P = (id: string) => store.getPerson(T, id)!, now = (id: string) => P(id).profileId ? svc.listProfiles(T).find(x => x.id === P(id).profileId)!.name : null;
  for (const [bad, why] of [[{ from: '2027-02-01', profileId: dayP.id }, /date has passed/], [{ from: 'next week', profileId: dayP.id }, /like 2027-01-31/], [{ from: '2027-03-08', profileId: 'nope' }, /unknown access profile/]] as const) assert.throws(() => profiles.addRoster(T, ann.id, bad, 'boss', t0), why);
  assert.throws(() => profiles.addRoster(T, vis.id, { from: '2027-03-08', profileId: dayP.id }, 'boss', t0), /employees and contractors/);
  // days this week (from today: at once), nights from next Monday, days again the Monday after
  profiles.addRoster(T, ann.id, { from: '2027-03-01', profileId: dayP.id }, 'boss', t0); assert.equal(now(ann.id), 'Day worker', 'an entry for today is in force at once');
  profiles.addRoster(T, ann.id, { from: '2027-03-08', profileId: nightP.id }, 'boss', t0); profiles.addRoster(T, ann.id, { from: '2027-03-15', profileId: dayP.id }, 'boss', t0);
  assert.deepEqual(profiles.roster(T).find(r => r.id === ann.id), { id: ann.id, name: 'Ann Able', employeeNo: 'E7', department: 'Plant', status: 'active', profileId: dayP.id, profile: 'Day worker', upcoming: [{ id: P(ann.id).profileRoster![1].id, from: '2027-03-08', profileId: nightP.id, profile: 'Night worker' }, { id: P(ann.id).profileRoster![2].id, from: '2027-03-15', profileId: dayP.id, profile: 'Day worker' }] });
  // Sunday 23:00 site time: still days. Monday 00:01 site time (22:01 UTC Sunday): nights, with the night group in place of the day group.
  assert.equal(profiles.apply(T, Date.parse('2027-03-07T21:00:00Z')), 0); assert.equal(now(ann.id), 'Day worker');
  assert.equal(profiles.apply(T, Date.parse('2027-03-07T22:01:00Z')), 1); assert.deepEqual([now(ann.id), [...P(ann.id).accessGroupIds].sort()], ['Night worker', [gYard.id, gNight.id].sort()]);
  assert.equal(profiles.apply(T, Date.parse('2027-03-08T10:00:00Z')), 0, 'once');
  // an admin moves her to days by hand mid-week: the roster does not put her back on nights
  svc.setPersonProfile(T, ann.id, dayP.id, 'boss'); assert.equal(profiles.apply(T, Date.parse('2027-03-10T10:00:00Z')), 0); assert.equal(now(ann.id), 'Day worker');
  // the next entry still takes effect on its date, and entries that have done their work are dropped
  svc.setPersonProfile(T, ann.id, nightP.id, 'boss'); assert.equal(profiles.apply(T, Date.parse('2027-03-15T08:00:00Z')), 1); assert.deepEqual([now(ann.id), P(ann.id).profileRoster!.map(r => r.from)], ['Day worker', ['2027-03-15']]);
  // "no profile from a date", a second entry on a date replaces the first, and removing an entry that has not come yet
  const t1 = Date.parse('2027-03-16T08:00:00Z'); profiles.addRoster(T, ann.id, { from: '2027-03-20', profileId: nightP.id }, 'boss', t1); const again = profiles.addRoster(T, ann.id, { from: '2027-03-20', profileId: null }, 'boss', t1);
  assert.deepEqual(again.profileRoster!.filter(r => r.from === '2027-03-20').map(r => r.profileId), [null]);
  profiles.apply(T, Date.parse('2027-03-20T08:00:00Z')); assert.deepEqual([now(ann.id), P(ann.id).accessGroupIds], [null, []]);
  const e = profiles.addRoster(T, ann.id, { from: '2027-04-01', profileId: dayP.id }, 'boss', Date.parse('2027-03-21T08:00:00Z')).profileRoster!.find(r => r.from === '2027-04-01')!;
  profiles.removeRoster(T, ann.id, e.id, 'boss'); assert.equal(profiles.apply(T, Date.parse('2027-04-02T08:00:00Z')), 0); assert.throws(() => profiles.removeRoster(T, ann.id, e.id), /not found/);
  // a whole team at once; someone who cannot be rostered is reported, the rest go through
  const r = profiles.addRosterMany(T, [ann.id, bob.id, vis.id, 'ghost'], { from: '2027-05-03', profileId: nightP.id }, 'boss', Date.parse('2027-04-02T08:00:00Z'));
  assert.deepEqual([r.added, r.skipped.map(s => [s.personId, /employees|not found/.test(s.why)])], [2, [[vis.id, true], ['ghost', true]]]);
  assert.throws(() => profiles.addRosterMany(T, [ann.id], { from: '2027-01-01', profileId: nightP.id }, 'boss', Date.parse('2027-04-02T08:00:00Z')), /date has passed/, 'a wrong date is refused for all, not skipped one by one');
  assert.equal(profiles.apply(T, Date.parse('2027-05-03T08:00:00Z')), 2); assert.deepEqual([now(ann.id), now(bob.id)], ['Night worker', 'Night worker']);
  assert.ok((store.auditLog(T, 500) as any[]).some(a => a.action === 'person.profile' && a.actor === 'roster'));
});

test('access chart: which areas a group or a profile opens, day by day, with past-midnight bands on the right days', () => {
  const { svc, profiles, day, night, gYard, gDay, gNight, gLab } = world();
  assert.deepEqual(weekOf(undefined)[3], [[0, 1440]]); assert.deepEqual(weekOf(day).map(d => d.map(b => b.join('-')).join(',')), ['', '360-840', '360-840', '360-840', '360-840', '360-840', '']);
  // nights Mon to Fri 22:00 to 06:00: Monday has only the late part, Tuesday to Friday both ends, Saturday only the early morning
  assert.deepEqual(weekOf(night).map(d => d.map(b => b.join('-')).join(',')), ['', '1320-1440', '0-360,1320-1440', '0-360,1320-1440', '0-360,1320-1440', '0-360,1320-1440', '0-360']);
  const g = profiles.chart(T, 'group', gDay.id); assert.deepEqual([g.kind, g.name, g.groups, g.areas.map(a => [a.areaId, a.terminals, a.always, a.days[1], a.days[0]]), g.holidays], ['group', 'Plant days', [{ id: gDay.id, name: 'Plant days', schedule: 'Day shift', onHoliday: 'as a normal day' }], [['plant', ['Plant door'], false, [[360, 840]], []]], ['2027-12-25']]);
  // a profile: its groups together. The plant is open days and nights (two groups), the yard always, the lab by day.
  const prof = svc.saveProfile(T, { name: 'Supervisor', groupIds: [gYard.id, gDay.id, gNight.id, gLab.id] }); const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able' }); svc.setPersonProfile(T, ann.id, prof.id);
  const c = profiles.chart(T, 'profile', prof.id);
  assert.deepEqual([c.kind, c.people, c.groups.map(x => x.schedule).sort(), c.areas.map(a => [a.areaId, a.always, a.via.sort(), a.days[2].map(b => b.join('-')).join(',')])], ['profile', 1, ['Always', 'Day shift', 'Day shift', 'Night shift'],
    [['lab', false, ['Lab days'], '360-840'], ['plant', false, ['Plant days', 'Plant nights'], '0-840,1320-1440'], ['yard', true, ['Yard always'], '0-1440']]]);
  assert.equal(profiles.chart(T, 'group', gYard.id).people, 1, 'people who have the group, through a profile too');
  assert.throws(() => profiles.chart(T, 'profile', 'nope'), /access profile not found/); assert.throws(() => profiles.chart(T, 'group', 'nope'), /access group not found/);
});

test('profiles over the API: admins build, clone and edit; operators assign and roster people; viewers read', async t => {
  const { svc, store, profiles, gYard, gDay, gNight } = world(), auth = new AuthService(store);
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'oper', PW, 'operator'); await auth.createAdmin(T, 'viewer1', PW, 'viewer');
  const server = createApi(svc, { auth, profiles, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const boss = await login('boss'), oper = await login('oper'), viewer = await login('viewer1');
  const made = await call(boss, 'POST', 'profiles', { name: 'Day worker', groupIds: [gYard.id, gDay.id] }); assert.equal(made.status, 201);
  assert.deepEqual([(await call(oper, 'POST', 'profiles', { name: 'X', groupIds: [gYard.id] })).status, (await call(oper, 'POST', `profiles/${made.json.id}/clone`, { name: 'Y' })).status, (await call(oper, 'DELETE', 'profiles/' + made.json.id)).status, (await call(oper, 'POST', `groups/${gDay.id}/clone`, { name: 'Z' })).status], [403, 403, 403, 403]);
  const clone = await call(boss, 'POST', `profiles/${made.json.id}/clone`, { name: 'Night worker' }); assert.deepEqual([clone.status, clone.json.groupIds.length], [201, 2]);
  const edited = await call(boss, 'POST', 'profiles/' + clone.json.id, { name: 'Night worker', groupIds: [gYard.id, gNight.id] }); assert.deepEqual([edited.status, edited.json.id, edited.json.groupIds.sort()], [200, clone.json.id, [gYard.id, gNight.id].sort()]);
  const gc = await call(boss, 'POST', `groups/${gDay.id}/clone`, { name: 'Plant days B' }); assert.deepEqual([gc.status, gc.json.areaIds], [201, ['plant']]);
  const ge = await call(boss, 'POST', 'groups/' + gc.json.id, { name: 'Plant days B', areaIds: ['plant', 'lab'] }); assert.deepEqual([ge.status, ge.json.id, ge.json.areaIds, store.listGroups(T).length], [200, gc.json.id, ['plant', 'lab'], 5]);
  assert.equal((await call(boss, 'POST', 'groups/nope', { name: 'X' })).status, 404);
  // reading: anyone with the Access screen
  assert.deepEqual((await call(viewer, 'GET', 'profiles')).json.map((x: any) => [x.name, x.people]), [['Day worker', 0], ['Night worker', 0]]);
  assert.equal((await call(viewer, 'GET', `profiles/chart?kind=profile&id=${made.json.id}`)).json.areas.length, 2);
  // an operator gives a person a profile, and rosters a change; a viewer cannot
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able' }), today = new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10), later = new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10);
  assert.equal((await call(viewer, 'POST', `people/${ann.id}/profile`, { profileId: made.json.id })).status, 403);
  const set = await call(oper, 'POST', `people/${ann.id}/profile`, { profileId: made.json.id }); assert.deepEqual([set.status, set.json.profileId, set.json.accessGroupIds.length, 'idHash' in set.json], [200, made.json.id, 2, false]);
  const ros = await call(oper, 'POST', `people/${ann.id}/roster`, { from: later, profileId: clone.json.id }); assert.deepEqual([ros.status, ros.json.profileRoster.map((r: any) => [r.from, r.profileId])], [201, [[later, clone.json.id]]]);
  assert.deepEqual((await call(viewer, 'GET', 'profiles/roster')).json.map((r: any) => [r.name, r.profile, r.upcoming.map((u: any) => u.profile)]), [['Ann Able', 'Day worker', ['Night worker']]]);
  assert.equal((await call(oper, 'DELETE', `people/${ann.id}/roster/${ros.json.profileRoster[0].id}`)).json.profileRoster.length, 0);
  // the whole team at once is for admins
  assert.equal((await call(oper, 'POST', 'profiles/roster', { personIds: [ann.id], from: today, profileId: clone.json.id })).status, 403);
  assert.deepEqual([(await call(boss, 'POST', 'profiles/roster', { personIds: [ann.id], from: today, profileId: clone.json.id })).json, store.getPerson(T, ann.id)!.profileId], [{ added: 1, skipped: [] }, clone.json.id]);
  // the person form saving her own groups (none) keeps the profile; taking the profile away leaves nothing
  assert.equal((await call(oper, 'PATCH', 'people/' + ann.id, { accessGroupIds: [] })).json.accessGroupIds.length, 2);
  assert.deepEqual((await call(oper, 'POST', `people/${ann.id}/profile`, { profileId: null })).json.accessGroupIds, []);
  assert.deepEqual([(await call(boss, 'DELETE', 'profiles/' + clone.json.id)).json, (await call(boss, 'GET', 'profiles')).json.length], [{ ok: true, people: 0 }, 1]);
});
