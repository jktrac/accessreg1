import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { LicenceService } from '../src/licence.ts';
import { MessageService } from '../src/messages.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const A = 'acme', B = 'bolt', P = 'supplier', NOW = Date.parse('2026-12-19T08:00:00Z'), H = 3_600_000, at = (h: number) => new Date(NOW + h * H).toISOString();
function setup() {
  const store = new Store(), ms = new MessageService(store, P);
  const users: Record<string, { username: string; type: string; typeLabel: string }[]> = {
    [A]: [{ username: 'ann', type: 'owner', typeLabel: 'Account owner' }, { username: 'adam', type: 'admin', typeLabel: 'System admin' }, { username: 'olga', type: 'operator', typeLabel: 'System operator' }, { username: 'oscar', type: 'operator', typeLabel: 'System operator' }, { username: 'rita', type: 'receptionist', typeLabel: 'Receptionist' }, { username: 'cara', type: 'role-77', typeLabel: 'Payroll clerk' }],
    [B]: [{ username: 'bob', type: 'owner', typeLabel: 'Account owner' }, { username: 'olga', type: 'operator', typeLabel: 'System operator' }] };
  ms.usersOf = t => users[t] ?? []; ms.clients = () => [A, B];
  const v = (tenant: string, username: string) => ({ tenant, username, type: users[tenant].find(u => u.username === username)!.type });
  const titles = (tenant: string, username: string, now = NOW) => ms.current(v(tenant, username), now).map(m => m.title);
  return { store, ms, v, titles };
}

test('a client administrator tells every user, chosen user types, or chosen users', () => {
  const { ms, titles, v } = setup();
  ms.send('client', A, { title: 'Stock take on Friday', body: 'Gates close at 16:00.' }, 'ann', NOW);
  ms.send('client', A, { title: 'New overtime rule', kind: 'change', about: 'Pay rate rules', audience: { users: { types: ['operator', 'role-77'] } }, mustConfirm: true }, 'ann', NOW);
  ms.send('client', A, { title: 'Your 2FA is due', audience: { users: { usernames: ['Rita', 'adam'] } } }, 'ann', NOW);
  assert.deepEqual(titles(A, 'olga'), ['New overtime rule', 'Stock take on Friday'], 'a message to confirm comes first'); assert.deepEqual(titles(A, 'cara'), ['New overtime rule', 'Stock take on Friday'], 'a client\'s own user type is a type too');
  assert.deepEqual(titles(A, 'rita'), ['Your 2FA is due', 'Stock take on Friday']); assert.deepEqual(titles(A, 'ann'), ['Stock take on Friday']); assert.deepEqual(titles(B, 'olga'), [], 'another client sees none of it, also a user of the same name');
  const m = ms.current(v(A, 'olga'), NOW)[0]; assert.equal(m.kindLabel, 'Change'); assert.equal(m.about, 'Pay rate rules'); assert.equal(m.mustConfirm, true); assert.equal(m.from, 'client');
  assert.throws(() => ms.send('client', A, { title: '' }, 'ann'), /needs a heading/); assert.throws(() => ms.send('client', A, { title: 'x', audience: { users: { types: [] } } }, 'ann'), /at least one user type/);
  assert.throws(() => ms.send('client', A, { title: 'x', audience: { users: { usernames: ['nobody'] } } }, 'ann'), /no user "nobody"/); assert.throws(() => ms.send('client', A, { title: 'x', audience: { users: 'some' } }, 'ann'), /who the message is for/);
  assert.throws(() => ms.send('client', A, { title: 'x', startsAt: at(2), endsAt: at(1) }, 'ann'), /end must be after/); assert.throws(() => ms.send('client', A, { title: 'x', startsAt: 'soon' }, 'ann'), /not a date/); assert.throws(() => ms.send('client', A, { title: 'x', endsAt: at(24 * 400) }, 'ann', NOW), /a year at most/);
  assert.equal(ms.send('client', A, { title: '  Tidy\u0007 me  ', body: 'a\r\nb' }, 'ann', NOW).title, 'Tidy me');
});

test('a message runs between its times, is dismissed or confirmed by each user for themselves, and stays in their list', () => {
  const { ms, titles, v, store } = setup();
  const later = ms.send('client', A, { title: 'Maintenance tonight', kind: 'maintenance', startsAt: at(2), endsAt: at(4) }, 'ann', NOW), rule = ms.send('client', A, { title: 'Read the new rule', mustConfirm: true }, 'ann', NOW);
  assert.deepEqual(titles(A, 'olga'), ['Read the new rule']); assert.deepEqual(titles(A, 'olga', NOW + 3 * H), ['Read the new rule', 'Maintenance tonight']); assert.deepEqual(titles(A, 'olga', NOW + 5 * H), ['Read the new rule'], 'gone after its end');
  ms.markSeen(v(A, 'olga'), rule.id, NOW + H); assert.deepEqual(titles(A, 'olga', NOW + H), []); assert.deepEqual(titles(A, 'oscar', NOW + H), ['Read the new rule'], 'one user confirming does not hide it from another');
  assert.doesNotThrow(() => ms.markSeen(v(A, 'olga'), rule.id)); assert.throws(() => ms.markSeen(v(B, 'bob'), rule.id), /no such message/); assert.throws(() => ms.markSeen(v(A, 'olga'), 'nope'), /no such message/);
  const box = ms.inbox(v(A, 'olga'), NOW + 3 * H); assert.deepEqual(box.map(m => [m.title, !!m.seenAt, m.running]), [['Maintenance tonight', false, true], ['Read the new rule', true, true]]);
  assert.deepEqual(ms.inbox(v(A, 'olga'), NOW).map(m => m.title), ['Read the new rule'], 'a message that has not started is not in the list yet'); assert.equal(ms.inbox(v(A, 'olga'), NOW + 5 * H).find(m => m.id === later.id)!.running, false);
  assert.deepEqual(ms.inbox(v(A, 'olga'), NOW + 100 * 24 * H).map(m => m.title), ['Read the new rule'], 'an ended message leaves the list after 90 days');
  assert.equal(store.findAudit(A, { action: 'messages.confirm' }).rows.length, 1, 'a confirmation is on the audit trail');
  // an urgent message goes above everything
  ms.send('client', A, { title: 'Evacuate block C', kind: 'urgent' }, 'ann', NOW + H); assert.equal(titles(A, 'oscar', NOW + 2 * H)[0], 'Evacuate block C');
});

test('the sender sees who a message reaches and who has seen it, and can change, show again or withdraw it', () => {
  const { ms, titles, v, store } = setup();
  const m = ms.send('client', A, { title: 'New clocking rule', audience: { users: { types: ['operator'] } }, mustConfirm: true }, 'ann', NOW); ms.markSeen(v(A, 'olga'), m.id, NOW);
  let s = ms.sent('client', A, NOW)[0]; assert.equal(s.reaches, 2); assert.equal(s.seenBy, 1); assert.deepEqual(s.notSeen, ['oscar']); assert.deepEqual(s.seenNames, ['olga']); assert.equal(s.state, 'running');
  ms.change('client', A, m.id, { title: 'New clocking rule (corrected)' }, 'ann', NOW); assert.deepEqual(titles(A, 'olga'), [], 'a small correction does not come back to people who had seen it'); assert.equal(titles(A, 'oscar')[0], 'New clocking rule (corrected)');
  ms.change('client', A, m.id, { body: 'Clock in before 07:00.', showAgain: true }, 'ann', NOW); assert.deepEqual(titles(A, 'olga'), ['New clocking rule (corrected)']); assert.equal(ms.current(v(A, 'olga'), NOW)[0].changed, true); assert.equal(ms.sent('client', A, NOW)[0].seenBy, 0);
  ms.change('client', A, m.id, { audience: { users: 'all' }, endsAt: at(5) }, 'ann', NOW); assert.equal(ms.sent('client', A, NOW)[0].reaches, 6); ms.change('client', A, m.id, { endsAt: '' }, 'ann', NOW); assert.equal(ms.sent('client', A, NOW)[0].endsAt, undefined);
  assert.equal(ms.sent('client', A, NOW + 0)[0].mustConfirm, true, 'what was not sent stays as it was');
  ms.withdraw('client', A, m.id, 'ann', NOW); assert.deepEqual(titles(A, 'oscar'), []); assert.deepEqual(ms.inbox(v(A, 'oscar'), NOW), []); assert.equal(ms.sent('client', A, NOW)[0].state, 'withdrawn'); assert.throws(() => ms.change('client', A, m.id, { title: 'x' }, 'ann'), /withdrawn/); assert.throws(() => ms.withdraw('client', A, 'nope', 'ann'), /no such/);
  assert.deepEqual(['messages.send', 'messages.change', 'messages.withdraw'].map(a => store.findAudit(A, { action: a }).rows.length), [1, 4, 1]);
  const o = ms.options(A); assert.deepEqual(o.types.find(t => t.id === 'operator'), { id: 'operator', name: 'System operator', users: 2 }); assert.equal(o.users.length, 6); assert.ok(o.kinds.some(k => k.id === 'billing'));
  assert.equal(ms.sent('client', A, NOW - H).length, 1); const w = ms.send('client', A, { title: 'Later', startsAt: at(9) }, 'ann', NOW); assert.equal(ms.sent('client', A, NOW).find(x => x.id === w.id)!.state, 'waiting'); assert.equal(ms.sent('client', A, NOW + 24 * H).find(x => x.id === w.id)!.state, 'running');
});

test('the supplier tells every client, chosen clients, chosen user types, or chosen users of one client', () => {
  const { ms, titles, v, store } = setup();
  ms.send('supplier', P, { title: 'Planned maintenance Sunday 02:00', kind: 'maintenance' }, 'tt', NOW);
  ms.send('supplier', P, { title: 'Invoice 1042 is overdue', kind: 'billing', audience: { clients: [B], users: { types: ['owner', 'admin'] } } }, 'tt', NOW);
  ms.send('supplier', P, { title: 'uFace firmware notice', kind: 'product', audience: { clients: [A] } }, 'tt', NOW);
  const one = ms.send('supplier', P, { title: 'Your licence key', audience: { clients: [A], users: { usernames: ['adam'] } }, mustConfirm: true }, 'tt', NOW);
  assert.deepEqual(titles(A, 'olga').sort(), ['Planned maintenance Sunday 02:00', 'uFace firmware notice']); assert.deepEqual(titles(A, 'adam')[0], 'Your licence key'); assert.equal(titles(A, 'adam').length, 3);
  assert.deepEqual(titles(B, 'bob').sort(), ['Invoice 1042 is overdue', 'Planned maintenance Sunday 02:00']); assert.deepEqual(titles(B, 'olga'), ['Planned maintenance Sunday 02:00'], 'billing goes to the owner and administrators only');
  assert.equal(ms.current(v(B, 'bob'), NOW).find(m => m.kind === 'billing')!.from, 'supplier');
  assert.throws(() => ms.send('supplier', P, { title: 'x', audience: { clients: ['ghost'] } }, 'tt'), /no client "ghost"/); assert.throws(() => ms.send('supplier', P, { title: 'x', audience: { clients: [] } }, 'tt'), /at least one client/);
  assert.throws(() => ms.send('supplier', P, { title: 'x', audience: { clients: 'all', users: { usernames: ['adam'] } } }, 'tt'), /for one client/); assert.throws(() => ms.send('supplier', P, { title: 'x', audience: { clients: [A, B], users: { usernames: ['olga'] } } }, 'tt'), /for one client/); assert.throws(() => ms.send('supplier', P, { title: 'x', audience: { clients: [B], users: { usernames: ['adam'] } } }, 'tt'), /bolt has no user "adam"/);
  // each user dismisses for themselves, in their own client; the supplier sees the count by client
  ms.markSeen(v(A, 'adam'), one.id, NOW); assert.equal(titles(A, 'adam').length, 2); ms.markSeen(v(A, 'olga'), ms.current(v(A, 'olga'), NOW).find(m => m.kind === 'maintenance')!.id, NOW); assert.equal(titles(B, 'olga').length, 1, 'olga at the other client is another person');
  const sent = ms.sent('supplier', P, NOW), maint = sent.find(m => m.kind === 'maintenance')!; assert.equal(maint.clients, 2); assert.equal(maint.reaches, 8); assert.equal(maint.seenBy, 1); assert.deepEqual(maint.perClient, [{ client: A, reaches: 6, seenBy: 1 }, { client: B, reaches: 2, seenBy: 0 }]);
  assert.equal(sent.find(m => m.kind === 'billing')!.reaches, 1); assert.equal(sent.find(m => m.id === one.id)!.seenBy, 1); assert.equal(sent[0].notSeen, undefined, 'the supplier is given counts, not the names of a client\'s users');
  assert.equal(ms.sent('client', A, NOW).length, 0, 'a client does not see the supplier\'s list'); assert.equal(store.findAudit(P, { action: 'messages.send' }).rows.length, 4);
  ms.withdraw('supplier', P, maint.id, 'tt', NOW); assert.deepEqual(titles(B, 'olga'), []);
  const solo = new MessageService(new Store()); assert.throws(() => solo.send('supplier', 'x', { title: 'x' }, 'tt'), /no supplier account/); assert.deepEqual(solo.sent('supplier', 'x'), []);
});

test('API: every signed-in user sees and dismisses their messages; only an administrator sends; only the supplier sends to clients', async t => {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } }, svc = new AccessService(store, host as any, [1]);
  const auth = new AuthService(store), lic = new LicenceService(store, P), ms = new MessageService(store, P), PW = 'Correct-Horse-Battery-9';
  ms.usersOf = tn => auth.listAdmins(tn).map(a => ({ username: a.username, type: a.type, typeLabel: a.typeLabel })); ms.clients = () => lic.overview().map((x: any) => x.tenant);
  await auth.createAdmin(P, 'ttech', PW, 'admin'); await auth.createAdmin(A, 'boss', PW, 'admin'); await auth.createAdmin(A, 'oper', PW, 'operator'); await auth.createAdmin(A, 'look', PW, 'viewer'); await auth.createAdmin(B, 'bob', PW, 'admin');
  const server = createApi(svc, { auth, licence: lic, messages: ms } as any); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`, tok: Record<string, string> = {};
  for (const [k, tn, u] of [['tt', P, 'ttech'], ['boss', A, 'boss'], ['oper', A, 'oper'], ['look', A, 'look'], ['bob', B, 'bob']]) tok[k] = (await auth.login(tn, u, PW)).token!;
  const call = async (who: string, m: string, p: string, body?: any) => { const r = await fetch(base + p, { method: m, headers: { authorization: 'Bearer ' + tok[who], 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => ({})) as any }; };
  assert.deepEqual((await call('look', 'GET', 'messages')).body, { current: [], canSend: false }); assert.equal((await call('boss', 'GET', 'messages')).body.canSend, true);
  for (const who of ['oper', 'look']) { assert.equal((await call(who, 'POST', 'messages', { title: 'x' })).status, 403, who); assert.equal((await call(who, 'GET', 'messages/sent')).status, 403, who); }
  const made = await call('boss', 'POST', 'messages', { title: 'Shift times change on Monday', kind: 'change', about: 'Shifts', audience: { users: { types: ['operator', 'viewer'] } }, mustConfirm: true }); assert.equal(made.status, 201);
  assert.equal((await call('boss', 'POST', 'messages', { title: '' })).status, 400);
  const mine = (await call('look', 'GET', 'messages')).body.current; assert.equal(mine.length, 1); assert.equal(mine[0].title, 'Shift times change on Monday'); assert.equal(mine[0].about, 'Shifts'); assert.equal((await call('boss', 'GET', 'messages')).body.current.length, 0); assert.equal((await call('bob', 'GET', 'messages')).body.current.length, 0);
  assert.equal((await call('look', 'POST', `messages/${made.body.id}/seen`)).status, 200, 'a view-only user can confirm a message'); assert.equal((await call('look', 'GET', 'messages')).body.current.length, 0); assert.equal((await call('look', 'GET', 'messages/inbox')).body.length, 1); assert.equal((await call('bob', 'POST', `messages/${made.body.id}/seen`)).status, 404);
  const sent = (await call('boss', 'GET', 'messages/sent')).body; assert.equal(sent.sent[0].reaches, 2); assert.deepEqual(sent.sent[0].seenNames, ['look']); assert.deepEqual(sent.sent[0].notSeen, ['oper']); assert.ok(sent.options.types.some((x: any) => x.id === 'viewer'));
  assert.equal((await call('boss', 'POST', `messages/${made.body.id}`, { title: 'Shift times change on Tuesday', showAgain: true })).status, 200); assert.equal((await call('look', 'GET', 'messages')).body.current[0].title, 'Shift times change on Tuesday');
  assert.equal((await call('boss', 'POST', `messages/${made.body.id}/withdraw`)).status, 200); assert.equal((await call('oper', 'GET', 'messages')).body.current.length, 0);
  // the supplier
  assert.equal((await call('boss', 'GET', 'platform/messages')).status, 403); assert.equal((await call('boss', 'POST', 'platform/messages', { title: 'x' })).status, 403);
  const opt = (await call('tt', 'GET', 'platform/messages')).body; assert.deepEqual(opt.clients, [A, B]); assert.ok(opt.types.some((x: any) => x.id === 'owner')); assert.deepEqual((await call('tt', 'GET', `platform/messages/users?client=${A}`)).body.map((u: any) => u.username).sort(), ['boss', 'look', 'oper']); assert.equal((await call('tt', 'GET', 'platform/messages/users?client=ghost')).status, 404);
  const all = await call('tt', 'POST', 'platform/messages', { title: 'Planned maintenance', kind: 'maintenance' }); assert.equal(all.status, 201); const bill = await call('tt', 'POST', 'platform/messages', { title: 'Invoice overdue', kind: 'billing', audience: { clients: [B] } }); assert.equal(bill.status, 201);
  assert.deepEqual((await call('look', 'GET', 'messages')).body.current.map((x: any) => [x.title, x.from]), [['Planned maintenance', 'supplier']]); assert.deepEqual((await call('bob', 'GET', 'messages')).body.current.map((x: any) => x.title).sort(), ['Invoice overdue', 'Planned maintenance']);
  assert.equal((await call('look', 'POST', `messages/${all.body.id}/seen`)).status, 200); assert.equal((await call('tt', 'GET', 'platform/messages')).body.sent.find((x: any) => x.id === all.body.id).seenBy, 1);
  assert.equal((await call('tt', 'POST', `platform/messages/${bill.body.id}/withdraw`)).status, 200); assert.equal((await call('bob', 'GET', 'messages')).body.current.length, 1);
  assert.equal((await call('boss', 'GET', 'messages/sent')).body.sent.every((x: any) => x.from === 'client'), true, 'a client never sees or changes the supplier\'s messages'); assert.equal((await call('boss', 'POST', `messages/${all.body.id}/withdraw`)).status, 404);
});

test('the screens: a banner bar on every screen, Messages under the user menu, and an offer to tell users after a setting is saved', async () => {
  const ui = (await import('node:fs')).readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  assert.match(ui, /<div id="msgbar"[^>]*hidden/); assert.match(ui, /<div id="chg-toast"[^>]*hidden/); assert.match(ui, /IN_MENU = \['account', 'messages',/); assert.match(ui, /views\.messages = async/);
  assert.match(ui, /try \{ chgMaybe\(method, path\); \}/, 'a saved setting leads to the offer'); assert.match(ui, /tab !== 'settings' \|\| !msgCanSend/, 'only on Settings, and only for someone who may send');
  const part = ui.slice(ui.indexOf('/* ---- Messages: banners'), ui.indexOf('/* ---- The assistant: a panel')); assert.ok(part.length > 2000); assert.doesNotMatch(part, /innerHTML/, 'a message is put on the page as text, never as markup');
  assert.match(ui, /msgNow = \[\]; msgCanSend = false; msgAt = 0;/, 'signing out clears the banners');
});

test('names: the product is TracRegisterOne and its access control part is Access Register', async () => {
  const fs = await import('node:fs'), ui = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8'), { PRODUCT } = await import('../src/branding.ts');
  assert.equal(PRODUCT, 'TracRegisterOne'); assert.match(ui, /<title>TracRegisterOne<\/title>/); assert.match(ui, /<span class="wordmark">Trac<b>Register<\/b>One<\/span>/);
  assert.match(ui, /g === 'access' && licensed\('access'\) \? 'Access Register' : label\(g\)/); assert.match(ui, /k === 'access' \? \(licensed\('access'\) \? 'Access rules' : 'Holidays'\)/); assert.match(ui, /\['access', 'Access Register'\]/);
  const left = ui.match(/Access Register/g)!.length; assert.ok(left >= 4 && left <= 12, `Access Register now names the access control part only (${left} places)`);
  for (const f of ['logo.png', 'mark.png', 'favicon.png', 'logo-print.png']) assert.ok(fs.statSync(new URL('../ui/brand/' + f, import.meta.url)).size > 1000, f);
  const { TOPICS } = await import('../src/assistant.ts'); assert.equal(JSON.stringify(TOPICS).includes('Open Access.'), false);
});
