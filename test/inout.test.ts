import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService, HttpError } from '../src/service.ts';
import { InOutService } from '../src/inout.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', all = () => true;
// 16 December 2026 is a Wednesday. The site is on South African time (UTC+2), so 07:00 there is 05:00 UTC.
const at = (hm: string, day = '2026-12-16') => Date.parse(`${day}T${hm}:00+02:00`);
function setup() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } }, svc = new AccessService(store, host as any, [1]), io = new InOutService(svc);
  for (const [id, direction, areaId] of [['gate-in', 'in', undefined], ['gate-out', 'out', undefined], ['ws-in', 'in', 'Workshop'], ['ws-out', 'out', 'Workshop']] as const) svc.addDevice(T, { id, name: id, vendor: 'simulator', host: '10.0.0.' + id.length, direction, areaId } as any);
  io.setSettings(T, { siteName: 'Cape Town HQ', tz: 'Africa/Johannesburg', perimeter: ['gate-in', 'gate-out'], passage: ['gate-in', 'gate-out', 'ws-in', 'ws-out'], alertRole: 'operator', areaAlertRole: 'operator' });
  const mk = (firstName: string, lastName: string, department: string, extra: any = {}) => svc.savePerson(T, { firstName, lastName, department, ...extra });
  const sales = ['Megan Adams', 'Daniel Botha', 'Zanele Dlamini', 'Ryan Jacobs', 'Sihle Khumalo', 'Priya Naidoo', 'Mark Smit', 'Aisha Yusuf'].map(n => mk(n.split(' ')[0], n.split(' ')[1], 'Sales'));
  const ryan = sales[3], karen = mk('Karen', 'Jacobs', 'Accounts', { phone: '021 555 0142' }), jason = mk('Jason', 'Adams', 'Technical');
  let n = 0, clock = at('09:00'); io.clock = () => clock;
  /** A swipe at a terminal, at a site-local time; the server receives it at that moment unless told otherwise. */
  const swipe = (deviceId: string, p: any, hm: string, o: { type?: string; id?: string; received?: string; day?: string } = {}) => { const t = at(hm, o.day); clock = o.received ? at(o.received, o.day) : t; return svc.ingestEvent(T, { deviceId, deviceEventId: o.id ?? 'e' + ++n, time: new Date(t).toISOString(), type: o.type ?? 'access_granted', userId: p.id } as any); };
  const fails = (f: () => unknown, status: number, like: RegExp) => assert.throws(f, (e: any) => e instanceof HttpError && e.status === status && like.test(e.message));
  const state = (owner: string, p: any, viewId = 'directory') => io.board(T, owner, { viewId }, all, clock).rows.find(r => r.id === p.id);
  return { svc, io, mk, sales, ryan, karen, jason, swipe, fails, state, setClock: (hm: string, day?: string) => { clock = at(hm, day); }, now: () => clock };
}

test('personal views: who appears, why, and what a change does (V01, V02, V03, S02)', () => {
  const { svc, io, mk, sales, ryan, karen, jason, fails } = setup();
  // V01: a department, two colleagues from elsewhere, and Ryan picked by name as well
  let v = io.saveView(T, 'anna', { name: ' Sales and support ', departments: ['Sales'], people: [karen.id, jason.id, ryan.id] });
  let m = io.members(T, v, all); assert.equal(m.length, 10);
  assert.deepEqual(m.filter(x => x.person.id === ryan.id).map(x => x.why), [['Sales', 'Added individually']], 'Ryan once, with both reasons');
  assert.equal(v.name, 'Sales and support'); fails(() => io.saveView(T, 'anna', { name: 'sales AND support' }), 409, /already have a view/);
  // V02a: a joiner appears; a transfer leaves unless another rule still includes them
  const joiner = mk('New', 'Starter', 'Sales'); assert.equal(io.members(T, v, all).length, 11);
  svc.savePerson(T, { ...joiner, department: 'Accounts' }); assert.equal(io.members(T, v, all).length, 10);
  assert.ok([karen, jason].every(p => io.members(T, v, all).some(x => x.person.id === p.id)));
  // V02b: exclude, restore, then take the department away: the explicit picks stay
  v = io.saveView(T, 'anna', { ...v, exclude: [ryan.id] }); assert.equal(io.members(T, v, all).length, 9);
  v = io.saveView(T, 'anna', { ...v, exclude: [] }); assert.equal(io.members(T, v, all).length, 10);
  v = io.saveView(T, 'anna', { ...v, departments: [] }); assert.deepEqual(io.members(T, v, all).map(x => x.person.firstName).sort(), ['Jason', 'Karen', 'Ryan']);
  // a view cannot widen what its owner may see, and inactive people drop out
  const noAccounts = (id: string) => id !== karen.id; assert.equal(io.members(T, v, noAccounts).length, 2);
  svc.savePerson(T, { ...jason, status: 'suspended' }); assert.equal(io.members(T, v, all).length, 2); svc.savePerson(T, { ...jason, status: 'active' });
  // V03: a copy, made the default; the other receptionist sees neither; order is the owner's
  const copy = io.saveView(T, 'anna', { ...v, id: undefined, name: 'Support only', makeDefault: true });
  assert.deepEqual([io.views(T, 'anna').views.map(x => x.name), io.views(T, 'anna').defaultId], [['Sales and support', 'Support only'], copy.id]);
  assert.equal(io.board(T, 'anna', {}, all).view?.id, copy.id, 'a new session opens the default');
  assert.deepEqual(io.views(T, 'ben').views, []); assert.equal(io.board(T, 'ben', {}, all).viewId, 'directory'); fails(() => io.board(T, 'ben', { viewId: copy.id }, all), 404, /view not found/);
  io.orderViews(T, 'anna', [copy.id, v.id]); assert.deepEqual(io.views(T, 'anna').views.map(x => x.name), ['Support only', 'Sales and support']);
  // S02: an older copy cannot silently overwrite a newer edit
  const onLaptop = io.saveView(T, 'anna', { ...v, name: 'Sales desk' }); fails(() => io.saveView(T, 'anna', { ...v, nameFmt: 'last' }), 409, /changed on another device/);
  assert.equal(io.saveView(T, 'anna', { ...v, id: undefined, name: 'Sales desk, phone copy', nameFmt: 'last' }).nameFmt, 'last'); assert.equal(io.views(T, 'anna').views.find(x => x.id === v.id)!.rev, onLaptop.rev);
  // deleting the default leaves no default, and the board opens the directory
  assert.equal(io.removeView(T, 'anna', copy.id).wasDefault, true); assert.equal(io.board(T, 'anna', {}, all).viewId, 'directory');
  assert.equal(sales.length, 8);
  // contractors are on the board; visitors are not
  const all0 = io.board(T, 'ben', { viewId: 'directory' }, all).counts.all; mk('Con', 'Tractor', 'Technical', { kind: 'contractor' }); mk('Vis', 'Itor', 'Technical', { kind: 'visitor' });
  assert.equal(io.board(T, 'ben', { viewId: 'directory' }, all).counts.all, all0 + 1);
});

test('the board: presence per location, search, totals and pins (D01, D02, P01)', () => {
  const { svc, io, ryan, karen, jason, swipe, state, now } = setup();
  assert.equal(state('anna', karen)!.state, 'unknown', 'nothing recorded: unknown, not out');
  swipe('gate-in', ryan, '07:32'); swipe('gate-in', karen, '08:10'); swipe('gate-out', karen, '09:32'); swipe('gate-in', jason, '07:10'); swipe('ws-in', jason, '07:15');
  assert.deepEqual([state('anna', ryan)!.state, state('anna', ryan)!.since, state('anna', karen)!.state], ['in', new Date(at('07:32')).toISOString(), 'out']);
  // someone can be in on site and out of the workshop: each board says which it means
  const ws = io.saveView(T, 'anna', { name: 'Workshop', loc: 'Workshop', all: true });
  assert.deepEqual([state('anna', jason, ws.id)!.state, state('anna', ryan, ws.id)!.state, io.board(T, 'anna', { viewId: ws.id }, all, now()).location], ['in', 'unknown', 'Cape Town HQ, Workshop']);
  // a repeat read while in keeps the first time; a refusal changes nothing; leaving the site leaves the workshop
  swipe('gate-in', ryan, '08:00'); swipe('gate-in', karen, '09:40', { type: 'access_denied' });
  assert.deepEqual([state('anna', ryan)!.since, state('anna', karen)!.state], [new Date(at('07:32')).toISOString(), 'out']);
  swipe('gate-out', jason, '10:00'); assert.deepEqual([state('anna', jason)!.state, state('anna', jason, ws.id)!.state], ['out', 'out']);
  // D02: search in either order, with accents and part names; totals are counted after the search and before the status tab
  let b = io.board(T, 'anna', { viewId: 'directory', search: 'jacobs' }, all, now()); assert.deepEqual([b.counts, b.rows.map(r => r.first)], [{ all: 2, in: 1, out: 1, unknown: 0 }, ['Karen', 'Ryan']]);
  b = io.board(T, 'anna', { viewId: 'directory', search: 'Jacóbs, kar', status: 'out' }, all, now()); assert.deepEqual([b.counts.all, b.rows.map(r => `${r.first} ${r.department}`)], [1, ['Karen Accounts']]);
  assert.equal(io.board(T, 'anna', { viewId: 'directory', search: '5550142' }, all, now()).rows[0].first, 'Karen', 'by phone number');
  svc.savePerson(T, { ...ryan, extension: '2417' }); assert.deepEqual(io.board(T, 'anna', { viewId: 'directory', search: '241' }, all, now()).rows.map(r => [r.first, r.extension]), [['Ryan', '2417']], 'by extension');
  assert.equal(io.board(T, 'anna', { viewId: 'directory', department: 'Sales' }, all, now()).counts.all, 8);
  // D01: a pinned person is first, and counted once
  const main = io.saveView(T, 'anna', { name: 'Main reception', all: true, pins: [karen.id], nameFmt: 'last', layout: 'table' });
  b = io.board(T, 'anna', { viewId: main.id }, all, now()); assert.deepEqual([b.rows[0].first, b.rows.filter(r => r.id === karen.id).length, b.counts.all], ['Karen', 1, 10]);
  // a view can show photos and email addresses; a photo is given only for someone this user may see
  svc.savePerson(T, { ...svc.store.getPerson(T, karen.id)!, email: 'karen@corp.example' }); const withMail = io.saveView(T, 'anna', { ...main, photos: true, emails: true, columns: ['email', 'since'] });
  b = io.board(T, 'anna', { viewId: main.id }, all, now()); assert.deepEqual([withMail.photos, withMail.emails, b.view!.columns, b.rows[0].email, b.rows[0].hasPhoto], [true, true, ['email', 'since'], 'karen@corp.example', false]);
  assert.equal(io.photo(T, karen.id, all), null); assert.throws(() => io.photo(T, karen.id, () => false), /person not found/);
  // looking for someone outside the view never changes the view
  assert.deepEqual(io.directory(T, 'adams', all, now()).map(r => r.first), ['Jason', 'Megan']); assert.deepEqual(io.directory(T, 'a', all, now()), []);
  // activity names what happened, newest first
  assert.deepEqual(io.activity(T, 'anna', 'directory', all, now()).slice(0, 2).map(x => `${x.name} ${x.what}`), ['Jason Adams Left', 'Karen Jacobs Left']);
});

test('entry alerts: only a new, confirmed arrival raises one, once (N01, N02, N03, P01, P02)', () => {
  const { io, ryan, karen, jason, swipe, fails, setClock, now } = setup();
  const inbox = (owner = 'anna') => io.inbox(T, owner), rule = (id: string) => io.myAlerts(T, 'anna', all, now()).rules.find(r => r.id === id)!;
  // N01: next entry to the site; it expires at the end of the local day
  setClock('09:00'); const a = io.addAlert(T, 'anna', 'operator', { personId: karen.id }, all, now());
  assert.equal(a.summary, 'Notify me once when Karen Jacobs next enters Cape Town HQ. This alert expires at the end of 2026-12-16 (Africa/Johannesburg).');
  assert.equal(a.rule.expiresAt, '2026-12-16T22:00:00.000Z'); assert.equal(io.board(T, 'anna', { viewId: 'directory' }, all, now()).rows.find(r => r.id === karen.id)!.bell, true);
  assert.equal(io.addAlert(T, 'anna', 'operator', { personId: karen.id }, all, now()).duplicate, true, 'the same alert again: the first one is offered instead');
  // P01: a refusal and a swipe at a terminal that is not an entrance raise nothing; the confirmed entry does, once, and a resend of it does not
  swipe('gate-in', karen, '09:05', { type: 'access_denied' }); swipe('ws-in', karen, '09:06'); assert.equal(inbox().length, 0);
  swipe('gate-in', karen, '09:14', { id: 'k1' }); swipe('gate-in', karen, '09:14', { id: 'k1' }); swipe('gate-in', karen, '09:20');
  assert.deepEqual(inbox().map(n => [n.name, n.where, n.at, n.kind]), [['Karen Jacobs', ['Cape Town HQ'], new Date(at('09:14')).toISOString(), 'entry']]);
  assert.deepEqual([rule(a.rule.id).state, rule(a.rule.id).fired], ['completed', 1]);
  swipe('gate-out', karen, '10:00'); swipe('gate-in', karen, '10:30'); assert.equal(inbox().length, 1, 'a later arrival creates none');
  // N02: every entry to the workshop. The site alone and the workshop exit raise nothing; two workshop entries raise two
  setClock('10:40'); fails(() => io.addAlert(T, 'anna', 'operator', { personId: jason.id, loc: 'Workshop', freq: 'every' }, all, now()), 400, /needs an end date/);
  fails(() => io.addAlert(T, 'anna', 'operator', { personId: jason.id, loc: 'Workshop', freq: 'every', until: '2027-03-01' }, all, now()), 400, /at most 30 days/);
  const w = io.addAlert(T, 'anna', 'operator', { personId: jason.id, loc: 'Workshop', freq: 'every', until: '2026-12-31' }, all, now());
  swipe('gate-in', jason, '10:45'); swipe('ws-in', jason, '10:50'); swipe('ws-out', jason, '11:20'); swipe('ws-in', jason, '11:40');
  assert.deepEqual(inbox().slice(1).map(n => [n.where[0], n.at]), [['Cape Town HQ, Workshop', new Date(at('10:50')).toISOString()], ['Cape Town HQ, Workshop', new Date(at('11:40')).toISOString()]]);
  assert.deepEqual([rule(w.rule.id).state, rule(w.rule.id).fired], ['active', 2]);
  // N03: asked for while the person is inside: nothing at once; it survives its view being deleted; the next arrival raises it
  const v = io.saveView(T, 'anna', { name: 'Temp', all: true }); setClock('11:45'); swipe('gate-in', ryan, '11:44');
  const r = io.addAlert(T, 'anna', 'operator', { personId: ryan.id }, all, now()); assert.equal(r.alreadyInside, true); const before = inbox().length;
  io.removeView(T, 'anna', v.id); swipe('gate-in', ryan, '11:50'); assert.equal(inbox().length, before, 'a repeat read while inside');
  swipe('gate-out', ryan, '12:00'); swipe('gate-in', ryan, '12:30'); assert.equal(inbox().length, before + 1); assert.equal(rule(r.rule.id).state, 'completed');
  // P02: an older event arriving after a newer exit neither reverses the exit nor counts as an arrival; a very late one is marked missed, not sent
  setClock('13:00'); swipe('gate-out', ryan, '13:00'); const again = io.addAlert(T, 'anna', 'operator', { personId: ryan.id }, all, now());
  swipe('gate-in', ryan, '12:45', { received: '13:01' }); assert.equal(io.board(T, 'anna', { viewId: 'directory' }, all, now()).rows.find(x => x.id === ryan.id)!.state, 'out'); assert.equal(inbox().length, before + 1);
  swipe('gate-in', ryan, '13:05', { received: '13:20' }); assert.deepEqual([inbox().length, rule(again.rule.id).missed, rule(again.rule.id).state], [before + 1, 1, 'active']);
  // other users have their own inbox; reading marks it
  assert.equal(inbox('ben').length, 0); io.readNotice(T, 'anna', 'all', now()); assert.ok(inbox().every(n => n.readAt));
  // cancel: nothing more is raised
  io.changeAlert(T, 'anna', w.rule.id, 'cancel', now()); swipe('ws-out', jason, '14:00'); swipe('ws-in', jason, '14:10'); assert.equal(inbox().length, before + 1);
  fails(() => io.changeAlert(T, 'ben', again.rule.id, 'cancel', now()), 404, /alert not found/);
});

test('alert hours, pausing, who may ask, and grant-only terminals (N04, A01, P01)', async () => {
  const { io, sales, karen, jason, swipe, fails, setClock, now } = setup(), megan = sales[0];
  // N04: a 07:00 to 17:00 window. 06:59 and 17:00 are outside it; 07:00 is inside. A one-time rule outside its hours stays available
  setClock('06:00'); const a = io.addAlert(T, 'anna', 'operator', { personId: karen.id, freq: 'every', until: '2026-12-31', from: '07:00', to: '17:00', days: [1, 2, 3, 4, 5] }, all, now());
  assert.equal(a.summary, 'Notify me each time Karen Jacobs enters Cape Town HQ, Mon, Tue, Wed, Thu, Fri from 07:00 to 17:00, through 2026-12-31 (Africa/Johannesburg).');
  swipe('gate-in', karen, '06:59'); swipe('gate-out', karen, '06:59'); assert.equal(io.inbox(T, 'anna').length, 0);
  swipe('gate-in', karen, '07:00'); swipe('gate-out', karen, '12:00'); assert.equal(io.inbox(T, 'anna').length, 1);
  swipe('gate-in', karen, '17:00'); swipe('gate-out', karen, '17:30'); assert.equal(io.inbox(T, 'anna').length, 1);
  swipe('gate-in', karen, '08:00', { day: '2026-12-19' }); swipe('gate-out', karen, '09:00', { day: '2026-12-19' }); assert.equal(io.inbox(T, 'anna').length, 1, 'a Saturday');
  // pausing: an arrival while paused is never sent, not even after resuming
  setClock('07:00', '2026-12-21'); io.changeAlert(T, 'anna', a.rule.id, 'pause', now()); swipe('gate-in', karen, '08:00', { day: '2026-12-21' }); swipe('gate-out', karen, '08:30', { day: '2026-12-21' });
  setClock('09:00', '2026-12-21'); io.changeAlert(T, 'anna', a.rule.id, 'resume', now()); assert.equal(io.inbox(T, 'anna').length, 1);
  swipe('gate-in', karen, '09:30', { day: '2026-12-21' }); assert.equal(io.inbox(T, 'anna').length, 2);
  // an alert past its end is expired
  setClock('08:00', '2027-01-02'); assert.equal(io.myAlerts(T, 'anna', all, now()).rules.find(r => r.id === a.rule.id)!.state, 'expired');
  // A01: seeing a name is not leave to follow the person. A viewer cannot ask; area alerts can be kept to administrators
  setClock('09:00'); fails(() => io.addAlert(T, 'vic', 'viewer', { personId: jason.id }, all, now()), 403, /does not allow alerts/);
  io.setSettings(T, { areaAlertRole: 'admin' }); fails(() => io.addAlert(T, 'anna', 'operator', { personId: jason.id, loc: 'Workshop' }, all, now()), 400, /choose a location/);
  assert.deepEqual(io.person(T, 'anna', 'operator', jason.id, all, now()).places.map(p => p.name), ['Cape Town HQ'], 'an area the user may not follow is not named');
  fails(() => io.person(T, 'anna', 'operator', jason.id, () => false, now()), 404, /person not found/);
  // P01: terminals that only say "access granted". No entry alert is offered; an "access granted" alert only where the organisation allows it, and it is called that
  io.setSettings(T, { passage: [] }); let site = io.person(T, 'anna', 'operator', jason.id, all, now()).places[0]; assert.deepEqual([site.kinds, /do not confirm/.test(site.why)], [[], true]);
  fails(() => io.addAlert(T, 'anna', 'operator', { personId: jason.id }, all, now()), 409, /do not confirm/);
  io.setSettings(T, { grantAlerts: true }); site = io.person(T, 'anna', 'operator', jason.id, all, now()).places[0]; assert.deepEqual(site.kinds, ['granted']);
  const g = io.addAlert(T, 'anna', 'operator', { personId: jason.id, kind: 'granted' }, all, now()); assert.match(g.summary, /next is granted access at Cape Town HQ/);
  const n0 = io.inbox(T, 'anna').length; swipe('gate-in', jason, '09:10'); assert.deepEqual([io.inbox(T, 'anna').length - n0, io.inbox(T, 'anna').at(-1)!.kind], [1, 'granted']);
  assert.equal(io.activity(T, 'anna', 'directory', all, now())[0].what, 'Access granted (in)');
  // N05: email that fails leaves one inbox item, marked failed; the completed rule stays complete
  io.setSettings(T, { passage: ['gate-in', 'gate-out'] }); let tries = 0; io.account = () => ({ email: 'anna@example.com' }); io.mail = async () => { tries++; throw new Error('mail server refused'); };
  setClock('09:21'); const m = io.addAlert(T, 'anna', 'operator', { personId: megan.id, email: true }, all, now()); assert.equal(m.rule.email, true);
  const n1 = io.inbox(T, 'anna').length; swipe('gate-in', megan, '09:25');   // nothing was known of Megan: a fresh confirmed entry counts await new Promise(r => setTimeout(r, 20));
  assert.deepEqual([io.inbox(T, 'anna').length - n1, tries >= 1, io.myAlerts(T, 'anna', all, now()).rules.find(r => r.id === m.rule.id)!.state], [1, true, 'completed']);
});

test('sort levels and the user\'s own positions (in or out first, then name, then department)', () => {
  const { io, mk, swipe, fails } = setup();
  const a = mk('Zed', 'Adams', 'Stores', { extension: '300' }), b = mk('Amy', 'Brown', 'Admin', { extension: '12' }), c = mk('Bob', 'Cole', 'Admin'), d = mk('Cat', 'Dube', 'Stores', { extension: '7' });
  let v = io.saveView(T, 'zoe', { name: 'Mine', people: [a.id, b.id, c.id, d.id], sortKeys: ['status', 'surname'] });
  const names = (view = v) => io.board(T, 'zoe', { viewId: view.id }, all, io.clock()).rows.map(r => r.last);
  for (const p of [a, b]) { swipe('gate-in', p, '07:00'); swipe('gate-out', p, '07:30'); } swipe('gate-in', c, '08:00'); swipe('gate-in', d, '08:05');
  assert.deepEqual(names(), ['Cole', 'Dube', 'Adams', 'Brown'], 'people who are in come first, then by surname');
  v = io.saveView(T, 'zoe', { ...v, sortKeys: ['statusOut', 'first'] }); assert.deepEqual(names(), ['Brown', 'Adams', 'Cole', 'Dube'], 'out first, then first name');
  v = io.saveView(T, 'zoe', { ...v, sortKeys: ['department', 'status', 'surname'] }); assert.deepEqual(names(), ['Cole', 'Brown', 'Dube', 'Adams'], 'department, then in first, then surname');
  v = io.saveView(T, 'zoe', { ...v, sortKeys: ['extension'] }); assert.deepEqual(names(), ['Dube', 'Brown', 'Adams', 'Cole'], 'extensions as numbers, a blank one last');
  fails(() => io.saveView(T, 'zoe', { ...v, sortKeys: ['shoe size'] }), 400, /sort order/);
  // the user's own positions: exactly as placed; someone added later goes after them, by the sort levels
  v = io.saveView(T, 'zoe', { ...v, sort: 'manual', sortKeys: ['surname'], order: [d.id, a.id, c.id, b.id] }); assert.deepEqual(names(), ['Dube', 'Adams', 'Cole', 'Brown']);
  const e = mk('Eve', 'Aaron', 'Admin'), f = mk('Fay', 'Zulu', 'Admin'); v = io.saveView(T, 'zoe', { ...v, people: [...v.people, f.id, e.id] }); assert.deepEqual(names(), ['Dube', 'Adams', 'Cole', 'Brown', 'Aaron', 'Zulu']);
  // a page from before sort levels sends one order only: it still works, and clears the levels
  v = io.saveView(T, 'zoe', { id: v.id, rev: v.rev, name: v.name, sort: 'first' }); assert.deepEqual(v.sortKeys, []); assert.deepEqual(names().slice(0, 2), ['Brown', 'Cole']);
});
