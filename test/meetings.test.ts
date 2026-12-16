import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService, HttpError } from '../src/service.ts';
import { MeetingRoomService } from '../src/meetings.ts';
import { VisitService } from '../src/visits.ts';
import { eligible } from '../src/sync/engine.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', MIN = 60_000, H = 3_600_000, DIR = '11111111-2222-3333-4444-555555555555', APP = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
// A meeting from 10:00 to 11:00 UTC on 17 December 2026.
const START = Date.parse('2026-12-17T10:00:00Z'), END = START + H, graphTime = (ms: number) => new Date(ms).toISOString().replace('Z', '0000');   // Graph: "2026-12-17T10:00:00.0000000", no Z
function setup() {
  const store = new Store('', 'k'.repeat(32)), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } }, svc = new AccessService(store, host as any, [1]);
  const calls: { url: string; init: any }[] = []; let events: any[] = [], fail: number | null = null, tokens = 0;
  const fake = async (url: string, init?: any) => { calls.push({ url, init });
    if (url.startsWith('https://login.microsoftonline.com/')) { tokens++; return init.body.includes('client_secret=right-secret') ? { ok: true, status: 200, json: async () => ({ access_token: 'tok' + tokens, expires_in: 3600 }), text: async () => '' } : { ok: false, status: 401, json: async () => ({ error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.' }), text: async () => '' }; }
    if (fail) return { ok: false, status: fail, json: async () => ({ error: { message: 'Access is denied.' } }), text: async () => '' };
    return { ok: true, status: 200, json: async () => ({ value: events }), text: async () => '' }; };
  const mr = new MeetingRoomService(svc, fake as any);
  for (const [id, direction] of [['board-in', 'in'], ['board-out', 'out'], ['other', 'in']] as const) svc.addDevice(T, { id, name: id, vendor: 'simulator', host: 'h-' + id, areaId: id === 'other' ? 'Lab' : 'Boardroom', direction } as any);
  const mk = (firstName: string, email?: string, extra: any = {}) => svc.savePerson(T, { firstName, lastName: 'T', email, accessGroupIds: [], ...extra });
  const hana = mk('Hana', 'hana@corp.example'), amir = mk('Amir', 'Amir@Corp.example'), dina = mk('Dina', 'dina@corp.example'), noMail = mk('Nomail');
  const event = (o: any = {}) => ({ id: 'ev1', subject: 'Quarterly review', isCancelled: false, sensitivity: 'normal', responseStatus: { response: 'accepted' }, start: { dateTime: graphTime(START), timeZone: 'UTC' }, end: { dateTime: graphTime(END), timeZone: 'UTC' }, organizer: { emailAddress: { address: 'Hana@corp.example' } },
    attendees: [{ type: 'required', status: { response: 'accepted' }, emailAddress: { address: 'amir@corp.example' } }, { type: 'optional', status: { response: 'declined' }, emailAddress: { address: 'dina@corp.example' } }, { type: 'required', status: { response: 'none' }, emailAddress: { address: 'guest@other.example' } }, { type: 'resource', status: { response: 'accepted' }, emailAddress: { address: 'boardroom@corp.example' } }], ...o });
  const on = (p: any) => [...(store.getPerson(T, p.id)!.meetingDevices ?? [])].sort();
  let n = 0; const swipe = (deviceId: string, p: any, at: number) => svc.ingestEvent(T, { deviceId, deviceEventId: 'e' + ++n, time: new Date(at).toISOString(), type: 'access_granted', userId: p.id } as any);
  const fails = (f: () => unknown, status: number, like: RegExp) => assert.throws(f, (e: any) => e instanceof HttpError && e.status === status && like.test(e.message));
  const connect = () => { mr.setSettings(T, { directoryId: DIR, clientId: APP, secret: 'right-secret' }); const room = mr.saveRoom(T, { name: 'Boardroom', email: 'Boardroom@corp.example', entryDeviceIds: ['board-in'], exitDeviceIds: ['board-out'] }); mr.setSettings(T, { enabled: true }); return room; };
  return { store, svc, mr, calls, hana, amir, dina, noMail, event, on, swipe, fails, connect, setEvents: (e: any[]) => { events = e; }, setFail: (s: number | null) => { fail = s; } };
}

test('a room booking lets its delegates in before the meeting, and only out after it', async () => {
  const { store, mr, calls, hana, amir, dina, noMail, event, on, swipe, connect, setEvents } = setup();
  connect(); setEvents([event()]);
  // 09:30: the meeting is known, nobody has access yet
  let st = await mr.sync(T, START - 30 * MIN); assert.deepEqual([st.ok, st.meetings], [true, 1]);
  assert.match(calls.find(c => c.url.includes('/calendarView'))!.url, /^https:\/\/graph\.microsoft\.com\/v1\.0\/users\/boardroom%40corp\.example\/calendarView\?startDateTime=/);
  assert.equal(calls.find(c => c.url.includes('/calendarView'))!.init.headers.authorization, 'Bearer tok1');
  assert.deepEqual([on(hana), on(amir)], [[], []]);
  let o = mr.overview(T, START - 30 * MIN)[0]; assert.deepEqual([o.room, o.subject, o.state, o.opensAt, o.delegates.map(d => d.name), o.notOnFile], ['Boardroom', 'Quarterly review', 'planned', new Date(START - 15 * MIN).toISOString(), ['Hana T', 'Amir T'], ['guest@other.example']]);
  // 09:45, fifteen minutes before: the organiser and whoever accepted are on the entry and the exit. Whoever declined, and anyone without a matching email, is not
  mr.tick(T, START - 15 * MIN); assert.deepEqual([on(hana), on(amir), on(dina), on(noMail)], [['board-in', 'board-out'], ['board-in', 'board-out'], [], []]);
  const amirNow = store.getPerson(T, amir.id)!, dev = (id: string) => store.listDevices(T).find(d => d.id === id)!;
  assert.deepEqual([eligible(amirNow, dev('board-in'), []), eligible(amirNow, dev('board-out'), []), eligible(amirNow, dev('other'), [])], [true, true, false], 'the room\'s terminals and no others');
  // during the meeting Amir steps out and comes back: both still work
  mr.clock = () => START + 20 * MIN; swipe('board-out', amir, START + 20 * MIN); mr.tick(T, START + 21 * MIN); assert.deepEqual(on(amir), ['board-in', 'board-out']);
  // 11:00, the end: nobody can enter any more; the way out stays open because the meeting may run over
  mr.tick(T, END); assert.deepEqual([on(hana), on(amir), mr.overview(T, END)[0].state], [['board-out'], ['board-out'], 'exit only']);
  // 11:20: Amir leaves by the exit. That closes it for him: he cannot come back in. Hana is still inside and can still leave
  mr.clock = () => END + 20 * MIN; swipe('board-out', amir, END + 20 * MIN); assert.deepEqual([on(amir), on(hana)], [[], ['board-out']]);
  assert.ok(mr.overview(T, END + 21 * MIN)[0].delegates.find(d => d.name === 'Amir T')!.left);
  // four hours after the end the way out closes for anyone who never swiped out
  mr.tick(T, END + 4 * H); assert.deepEqual(on(hana), []);
});

test('lead time, cancelled and moved meetings, private subjects, and trouble at Microsoft', async () => {
  const { mr, hana, amir, event, on, connect, setEvents, setFail, fails } = setup();
  const room = connect(); mr.setSettings(T, { leadMinutes: 30, exitHours: 1 }); setEvents([event({ sensitivity: 'private' })]);
  await mr.sync(T, START - 29 * MIN); assert.deepEqual([on(amir), mr.overview(T, START - 29 * MIN)[0].subject], [['board-in', 'board-out'], 'Private meeting'], 'thirty minutes before, as set; a private subject is not shown');
  // Microsoft cannot be reached: the meetings last seen stand, and the fault is reported
  setFail(403); let st = await mr.sync(T, START - 20 * MIN); assert.deepEqual([st.ok, /Boardroom: Microsoft answered 403 \(Access is denied\.\)/.test(st.error!), on(amir)], [false, true, ['board-in', 'board-out']]);
  // the meeting is moved to an hour later: access goes until the new time comes
  setFail(null); setEvents([event({ start: { dateTime: new Date(START + H).toISOString() }, end: { dateTime: new Date(END + H).toISOString() } })]);
  await mr.sync(T, START - 10 * MIN); assert.deepEqual(on(amir), []); mr.tick(T, START + 31 * MIN); assert.deepEqual(on(amir), ['board-in', 'board-out']);
  // cancelled: gone at the next read
  setEvents([event({ isCancelled: true })]); await mr.sync(T, START + 40 * MIN); assert.deepEqual([on(amir), on(hana), mr.meetings(T).length], [[], [], 0]);
  // switching it off, or taking the room away, removes every meeting grant
  setEvents([event()]); await mr.sync(T, START); assert.deepEqual(on(hana), ['board-in', 'board-out']);
  mr.setSettings(T, { enabled: false }); assert.deepEqual(on(hana), []);
  mr.setSettings(T, { enabled: true }); await mr.sync(T, START); assert.deepEqual(on(hana), ['board-in', 'board-out']); mr.removeRoom(T, room.id); assert.deepEqual(on(hana), []);
  // set-up is checked
  fails(() => mr.setSettings(T, { directoryId: 'contoso' }), 400, /directory \(tenant\) ID looks like/);
  fails(() => mr.saveRoom(T, { name: 'Lab', email: 'lab@corp.example', entryDeviceIds: [] }), 400, /at least one entry terminal/);
  fails(() => mr.saveRoom(T, { name: 'Lab', email: 'lab@corp.example', entryDeviceIds: ['other'], exitDeviceIds: ['other'] }), 400, /either an entry or an exit/);
  fails(() => mr.saveRoom(T, { name: 'Lab', email: 'not-an-address', entryDeviceIds: ['other'] }), 400, /email address of the room/);
});

test('the connection: the secret is never given back, and a wrong one is reported in plain words', async () => {
  const { store, mr, fails } = setup();
  fails(() => mr.setSettings(T, { enabled: true }), 400, /before switching this on/);
  const s = mr.setSettings(T, { directoryId: DIR, clientId: APP, secret: 'wrong-secret' }); assert.deepEqual([s.hasSecret, 'secret' in s, JSON.stringify(s).includes('wrong-secret')], [true, false, false]);
  assert.ok(!store.getSetting(T, 'meetings.secret')!.includes('wrong-secret'), 'stored encrypted');
  await assert.rejects(() => mr.test(T), (e: any) => e instanceof HttpError && e.status === 502 && /Microsoft refused the sign-in: AADSTS7000215/.test(e.message));
  mr.setSettings(T, { secret: 'right-secret' }); assert.match((await mr.test(T)).message, /Signed in to Microsoft\. Add a room/);
  const cut = new MeetingRoomService(new AccessService(new Store('', 'k'.repeat(32)), {} as any, [1]), (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); }) as any);
  cut.setSettings(T, { directoryId: DIR, clientId: APP, secret: 'x' }); await assert.rejects(() => cut.test(T), (e: any) => e instanceof HttpError && e.status === 502 && /Could not reach Microsoft \(login\.microsoftonline\.com\).*ENOTFOUND/.test(e.message));
});

test('the room must accept: a request it has not answered opens nothing; the schedule says Reserved; rooms can be listed from Microsoft', async () => {
  const { mr, amir, event, on, connect, setEvents, calls } = setup();
  connect();
  // asked for, not yet accepted (a room that needs approval): shown as pending, no access; declined by the room: not a booking at all
  setEvents([event({ responseStatus: { response: 'tentativelyAccepted' } }), event({ id: 'ev2', responseStatus: { response: 'declined' } })]);
  await mr.sync(T, START); assert.deepEqual([mr.meetings(T).length, mr.overview(T, START)[0].state, on(amir)], [1, 'pending', []]);
  let sch = mr.schedule(T, START); assert.deepEqual([sch.rooms[0].state, sch.rooms[0].bookings.map(b => [b.title, b.pending])], ['available', [['Awaiting the room\'s answer', true]]]);
  // the room accepts: now it is a booking, and it opens
  setEvents([event()]); await mr.sync(T, START); assert.deepEqual([mr.overview(T, START)[0].state, on(amir)], ['open', ['board-in', 'board-out']]);
  // the schedule is for everyone to see, so by default it says only "Reserved", and never who is invited
  sch = mr.schedule(T, START + 10 * MIN); assert.deepEqual([sch.rooms[0].state, sch.rooms[0].until, sch.rooms[0].bookings[0].title, sch.rooms[0].bookings[0].organizer, JSON.stringify(sch).includes('amir@')], ['reserved', new Date(END).toISOString(), 'Reserved', '', false]);
  mr.setSettings(T, { showSubjects: true }); assert.deepEqual([mr.schedule(T, START).rooms[0].bookings[0].title, mr.schedule(T, END + MIN).rooms[0].state], ['Quarterly review', 'available']);
  // rooms listed from Microsoft 365, with the ones already added marked
  setEvents([{ displayName: 'Cape Town Boardroom', emailAddress: 'Boardroom@corp.example', building: 'Head Office', floorNumber: 1, capacity: 12 }, { displayName: 'Training Room', emailAddress: 'training@corp.example', capacity: 20 }, { displayName: 'No mailbox' }]);
  const found = await mr.discover(T, START); assert.deepEqual(found.map(r => [r.name, r.email, r.building, r.floor, r.capacity, r.added]), [['Cape Town Boardroom', 'boardroom@corp.example', 'Head Office', '1', 12, true], ['Training Room', 'training@corp.example', '', '', 20, false]]);
  assert.ok(calls.some(c => c.url === 'https://graph.microsoft.com/v1.0/places/microsoft.graph.room?$top=100'));
  const r = mr.saveRoom(T, { name: 'Training Room', email: 'training@corp.example', entryDeviceIds: ['other'], building: 'Head Office', floor: '2', capacity: 20 }); assert.deepEqual([r.building, r.floor, r.capacity], ['Head Office', '2', 20]);
});

test('outside guests of a meeting are booked as visitors of the organiser, and follow the meeting', async () => {
  const { store, svc, mr, hana, amir, event, on, connect, setEvents } = setup();
  const visits = new VisitService(svc, 'test-secret-key-0123456789'), lobby = svc.saveGroup(T, { name: 'Visitors', areaIds: ['Lobby'] }); visits.setVisitorGroup(T, lobby.id);
  mr.visitors = { invite: (t, input, actor, now) => visits.invite(t, input, actor, now), cancel: (t, id, actor) => visits.cancel(t, id, actor), get: (t, id) => store.getVisit(t, id) };
  connect(); const guests = [{ type: 'required', status: { response: 'none' }, emailAddress: { address: 'Peter.Jones@other.example', name: 'Peter Jones' } }, { type: 'optional', status: { response: 'none' }, emailAddress: { address: 'mary@other.example', name: 'mary@other.example' } },
    { type: 'required', status: { response: 'accepted' }, emailAddress: { address: 'amir@corp.example', name: 'Amir T' } }, { type: 'required', status: { response: 'none' }, emailAddress: { address: 'newhire@corp.example', name: 'New Hire' } }];
  setEvents([event({ attendees: guests })]);
  const list = () => (visits.list(T) as any[]).map(v => [v.visitorName, v.hostName, v.status, v.expectedFrom, v.expectedTo]).sort();
  // the organiser is not a host yet: nothing is booked, and the screen says why
  await mr.sync(T, START - 3 * H); assert.deepEqual(list(), []); assert.match(mr.overview(T, START - 3 * H)[0].guestNote, /Hana T is not a host, so the guests are not booked/);
  // once she is, each outside guest gets a visit with her as host, for the meeting's time (from the lead time before it, to an hour or more after). A colleague who is only missing from the people list is not a visitor
  svc.savePerson(T, { ...store.getPerson(T, hana.id)!, canHost: true });
  await mr.sync(T, START - 3 * H);
  assert.deepEqual(list(), [['Peter Jones', 'Hana T', 'invited', new Date(START - 15 * MIN).toISOString(), new Date(END + 4 * H).toISOString()], ['mary (guest)', 'Hana T', 'invited', new Date(START - 15 * MIN).toISOString(), new Date(END + 4 * H).toISOString()]].sort());
  assert.deepEqual(mr.overview(T, START - 3 * H)[0].guests.map(g => [g.email, g.name, g.visit]), [['peter.jones@other.example', 'Peter Jones', 'invited'], ['mary@other.example', '', 'invited'], ['newhire@corp.example', 'New Hire', 'same company, not on file']]);
  await mr.sync(T, START - 2 * H); assert.equal(list().length, 2, 'reading again books nobody twice');
  // a guest who has checked in at reception is let in at the room like the other delegates; one who has not is not
  const peter = (visits.list(T) as any[]).find(v => v.visitorName === 'Peter Jones'); visits.checkIn(T, peter.id, {}, 'reception', START - 10 * MIN); mr.tick(T, START - 5 * MIN);
  assert.deepEqual([on({ id: peter.personId }), on(amir)], [['board-in', 'board-out'], ['board-in', 'board-out']]);
  const mary = (visits.list(T) as any[]).find(v => v.visitorName === 'mary (guest)'); assert.deepEqual(on({ id: mary.personId }), []);
  // Mary is taken off the meeting: her visit is cancelled. Peter, already inside, is left alone
  setEvents([event({ attendees: guests.filter(g => !/mary/.test(g.emailAddress.address)) })]); await mr.sync(T, START + 5 * MIN);
  assert.deepEqual((visits.list(T) as any[]).map(v => [v.visitorName, v.status]).sort(), [['Peter Jones', 'checked_in'], ['mary (guest)', 'cancelled']]);
});

test('a moved or cancelled meeting moves or cancels its guests\' visits; it can be switched off', async () => {
  const { store, svc, mr, hana, event, connect, setEvents } = setup();
  const visits = new VisitService(svc, 'test-secret-key-0123456789'), lobby = svc.saveGroup(T, { name: 'Visitors', areaIds: ['Lobby'] }); visits.setVisitorGroup(T, lobby.id);
  mr.visitors = { invite: (t, input, actor, now) => visits.invite(t, input, actor, now), cancel: (t, id, actor) => visits.cancel(t, id, actor), get: (t, id) => store.getVisit(t, id) };
  connect(); svc.savePerson(T, { ...store.getPerson(T, hana.id)!, canHost: true });
  const guest = [{ type: 'required', status: { response: 'none' }, emailAddress: { address: 'peter@other.example', name: 'Peter Jones' } }], states = () => (visits.list(T) as any[]).map(v => [v.status, v.expectedFrom]).sort();
  // a request the room has not accepted books nobody
  setEvents([event({ attendees: guest, responseStatus: { response: 'notResponded' } })]); await mr.sync(T, START - 5 * H); assert.deepEqual(states(), []);
  setEvents([event({ attendees: guest })]); await mr.sync(T, START - 5 * H); assert.deepEqual(states(), [['invited', new Date(START - 15 * MIN).toISOString()]]);
  // moved an hour later: the first visit is cancelled and a new one made for the new time
  setEvents([event({ attendees: guest, start: { dateTime: new Date(START + H).toISOString() }, end: { dateTime: new Date(END + H).toISOString() } })]); await mr.sync(T, START - 4 * H);
  assert.deepEqual(states(), [['cancelled', new Date(START - 15 * MIN).toISOString()], ['invited', new Date(START + H - 15 * MIN).toISOString()]]);
  // cancelled: the visit goes too
  setEvents([]); await mr.sync(T, START - 3 * H); assert.deepEqual(states().map(s => s[0]), ['cancelled', 'cancelled']);
  // switched off: guests are listed but not booked
  mr.setSettings(T, { inviteGuests: false }); setEvents([event({ attendees: guest })]); await mr.sync(T, START - 2 * H); assert.equal(states().length, 2); assert.match(mr.overview(T, START - 2 * H)[0].guestNote, /switched off/);
});

test('guest handling is the client\'s choice: confirmed guests only, organisers made hosts, and the client\'s own domains', async () => {
  const { store, svc, mr, hana, event, connect, setEvents, fails } = setup();
  const visits = new VisitService(svc, 'test-secret-key-0123456789'); visits.setVisitorGroup(T, svc.saveGroup(T, { name: 'Visitors', areaIds: ['Lobby'] }).id);
  mr.visitors = { invite: (t, input, actor, now) => visits.invite(t, input, actor, now), cancel: (t, id, actor) => visits.cancel(t, id, actor), get: (t, id) => store.getVisit(t, id) };
  connect(); const att = (address: string, name: string) => ({ type: 'required', status: { response: 'none' }, emailAddress: { address, name } });
  setEvents([event({ attendees: [att('peter@other.example', 'Peter Jones'), att('mary@other.example', 'Mary Williams'), att('sam@sister-company.example', 'Sam Sister')] })]);
  const names = () => (visits.list(T) as any[]).filter(v => v.status === 'invited').map(v => v.visitorName).sort();
  // the organiser is made a host automatically; a sister company's domain is the client's own, so Sam is not a visitor
  fails(() => mr.setSettings(T, { ownDomains: 'not a domain' }), 400, /own email domains look like/); fails(() => mr.setSettings(T, { guestMode: 'some' }), 400, /all of them, or only those confirmed/);
  mr.setSettings(T, { autoHost: true, ownDomains: 'Sister-Company.example, @corp.example', guestMode: 'confirm' }); assert.deepEqual(mr.settings(T).ownDomains, ['sister-company.example', 'corp.example']);
  await mr.sync(T, START - 3 * H); assert.equal(store.getPerson(T, hana.id)!.canHost, true);
  // only confirmed guests: nobody is booked until someone says who is coming in person
  assert.deepEqual(names(), []); assert.match(mr.overview(T, START - 3 * H)[0].guestNote, /Waiting for the host or reception/);
  const waiting = mr.pendingGuests(T, undefined, START - 3 * H); assert.deepEqual(waiting.map(g => [g.name, g.decision, g.host]), [['Peter Jones', 'waiting', 'Hana T'], ['Mary Williams', 'waiting', 'Hana T']]);
  // a host decides only for their own meetings
  assert.deepEqual(mr.pendingGuests(T, 'someone-else', START - 3 * H), []); fails(() => mr.decideGuest(T, waiting[0].key, true, 'x', 'someone-else', START - 3 * H), 404, /not on a coming meeting of yours/);
  mr.decideGuest(T, waiting[0].key, true, 'hana', hana.id, START - 3 * H); mr.decideGuest(T, waiting[1].key, false, 'hana', hana.id, START - 3 * H);   // Peter comes in person, Mary joins online
  assert.deepEqual(names(), ['Peter Jones']); await mr.sync(T, START - 2 * H); assert.deepEqual(names(), ['Peter Jones']);
  assert.deepEqual(mr.pendingGuests(T, hana.id, START - 2 * H).map(g => g.decision), ['booked', 'skip']);
  // a change of mind: Mary comes after all; Peter does not
  mr.decideGuest(T, waiting[1].key, true, 'rec', undefined, START - 2 * H); mr.decideGuest(T, waiting[0].key, false, 'rec', undefined, START - 2 * H); assert.deepEqual(names(), ['Mary Williams']);
  // back to booking everyone: those not turned down are booked at the next read
  mr.setSettings(T, { guestMode: 'all' }); setEvents([event({ id: 'ev9', attendees: [att('zed@other.example', 'Zed Guest')] })]); await mr.sync(T, START - H); assert.deepEqual(names(), ['Zed Guest']);
});
