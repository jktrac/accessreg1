import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { PayPeriodService } from '../src/payperiods.ts';
import { HourCategoryService } from '../src/hourcats.ts';
import { NoteService } from '../src/notes.ts';
import { PayScriptService } from '../src/payscript.ts';
import { AssistantService, TOPICS, match, looksLikeRule } from '../src/assistant.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 'acme', KEY = 'sk-test-very-secret-key';
function setup() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), tna = new TnaService(svc), pay = new PayPeriodService(svc, tna), hours = new HourCategoryService(svc, tna, pay), notes = new NoteService(svc, hours), ps = new PayScriptService(svc, tna, hours, notes), as = new AssistantService(svc, ps);
  hours.scripts = ps; as.allowed = async () => undefined;
  hours.setCategories(T, { categories: [{ code: 'R5', name: 'Rate 5', rate: 2.5 }, { code: 'OT15', name: 'Overtime 1.5', rate: 1.5 }] }, 'admin'); notes.setTypes(T, { types: [{ code: 'PERM', name: 'Permission to be away', points: 0, permission: true }] }, 'admin');
  svc.savePerson(T, { firstName: 'Zebedee', lastName: 'Quuxworthy', employeeNo: 'E77123', idNumber: '8001015009087' });
  const calls: { url: string; headers: any; body: any }[] = []; let answer: any = { text: 'ok', topics: [], rule: null }, status = 200;
  as.fetch = (async (url: any, init: any) => { const body = JSON.parse(init.body); calls.push({ url: String(url), headers: init.headers, body }); const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
    return new Response(JSON.stringify(status === 200 ? (body.system !== undefined ? { content: [{ type: 'text', text }] } : { choices: [{ message: { content: text } }] }) : { error: { message: 'bad key' } }), { status }); }) as any;
  return { svc, ps, as, hours, calls, say: (a: any, s = 200) => { answer = a; status = s; } };
}
const admin = { actor: 'ann', isAdmin: true }, guard = { actor: 'gus', isAdmin: false };

test('the help topics are sound: each has steps and a screen, and guided tours are ones that exist', () => {
  const ids = new Set<string>(), tabs = new Set(['people', 'idcards', 'events', 'alarms', 'audit', 'access', 'devices', 'visitors', 'meetingreg', 'reports', 'repwriter', 'rollcall', 'board', 'tna', 'shiftreg', 'settings', 'admins', 'account', 'dashboard', 'messages']);
  for (const t of TOPICS) { assert.ok(!ids.has(t.id), t.id); ids.add(t.id); assert.ok(tabs.has(t.tab), `${t.id}: ${t.tab}`); assert.ok(t.steps.length >= 2 && t.steps.length <= 7, t.id); assert.equal(!!t.cat, t.tab === 'settings', t.id); }
  assert.ok(TOPICS.length >= 35);
});

test('a question is matched to the right topic without any AI', () => {
  const top = (q: string) => match(q)[0]?.topic.id;
  for (const [q, id] of [['how do I add a new employee', 'add-person'], ['someone forgot to clock out', 'correct-day'], ['why was a person refused at the door', 'why-refused'], ['book a visitor for tomorrow', 'visitor-book'], ['a guest has arrived at reception', 'visitor-checkin'],
    ['print an id card', 'id-card'], ['how do I export the payroll file', 'payroll'], ['run a fire drill roll call', 'rollcall'], ['plan next week on the roster', 'roster-week'], ['change my password', 'password'], ['emails are not arriving', 'email-server'],
    ['load public holidays', 'holidays'], ['approve the timesheets for the period', 'approve'], ['who changed this record', 'audit'], ['import staff from a spreadsheet', 'import-people'], ['authorise overtime for saturday', 'overtime'], ['add annual leave hours', 'leave-hours']] as const) assert.equal(top(q), id, q);
  assert.deepEqual(match('purple monkey dishwasher'), []); assert.deepEqual(match(''), []);
  assert.equal(looksLikeRule('rate 5 is all the hours worked for the day in excess of the standard hours'), true); assert.equal(looksLikeRule('what is the overtime rate'), false); assert.equal(looksLikeRule('add a person'), false);
});

test('built in: the answer is the steps and where to go, an administrator job says so, and a rule description points to the rule editor', async () => {
  const { as, calls } = setup();
  const a = await as.ask(T, { question: 'How do I correct a missing clocking?' }, guard); assert.equal(a.by, 'built-in'); assert.equal(a.topics[0].id, 'correct-day'); assert.equal(a.topics[0].tab, 'tna'); assert.equal(a.topics[0].tour, 'tna'); assert.ok(a.topics[0].steps.length >= 3); assert.match(a.text, /Here is how to correct/);
  const b = await as.ask(T, { question: 'set up a shift' }, guard); assert.equal(b.topics[0].id, 'shifts'); assert.equal(b.topics[0].cat, 'tna'); assert.match(b.text, /An administrator does this/); assert.doesNotMatch((await as.ask(T, { question: 'set up a shift' }, admin)).text, /administrator does this/);
  const c = await as.ask(T, { question: 'rate 5 is all the hours worked for the day in excess of the standard hours unless absent the prior day' }, admin); assert.equal(c.topics[0].id, 'pay-rules'); assert.match(c.notice ?? '', /AI answers switched on/); assert.equal(c.draft, undefined);
  const d = await as.ask(T, { question: 'xyzzy plugh' }, guard); assert.deepEqual(d.topics, []); assert.match(d.text, /could not match/);
  await assert.rejects(as.ask(T, { question: '  ' }, guard), /type a question/); assert.equal(calls.length, 0, 'nothing left the server');
  assert.equal(as.topics('tna')[0].tab, 'tna', 'the topics for the screen you are on come first');
});

test('AI answers need the double knock, a key and an https address; the key is never shown', async () => {
  const { as, svc } = setup();
  assert.deepEqual(as.settings(T), { enabled: true, ai: { enabled: false, format: 'anthropic', url: 'https://api.anthropic.com/v1/messages', model: 'claude-sonnet-5-5', hasKey: false } }); assert.equal(as.aiLive(T), false);
  await assert.rejects(as.set(T, { ai: { enabled: true } }, 'ann'), /need the key/); await assert.rejects(as.set(T, { ai: { enabled: true, key: KEY, url: 'http://insecure.example/v1' } }, 'ann'), /https/);
  as.allowedBySupplier = () => false; await assert.rejects(as.set(T, { ai: { enabled: true, key: KEY } }, 'ann'), /supplier has not enabled AI/); assert.equal(as.settings(T).ai.hasKey, false);
  as.allowedBySupplier = () => true; as.allowed = async () => 'it is a private address'; await assert.rejects(as.set(T, { ai: { enabled: true, key: KEY } }, 'ann'), /cannot be used: it is a private address/); as.allowed = async () => undefined;
  const s = await as.set(T, { ai: { enabled: true, key: KEY } }, 'ann'); assert.equal(s.ai.hasKey, true); assert.equal(as.aiLive(T), true); assert.equal(JSON.stringify([s, svc.store.findAudit(T, {}).rows, svc.store.getSetting(T, 'assistant.settings')]).includes(KEY), false);
  as.allowedBySupplier = () => false; assert.equal(as.aiLive(T), false, 'the supplier can take AI away again'); as.allowedBySupplier = () => true;
  assert.equal((await as.set(T, { ai: { format: 'openai', model: 'some-model' } }, 'ann')).ai.url, 'https://api.openai.com/v1/chat/completions'); await assert.rejects(as.set(T, { ai: { format: 'anthropic', model: '' } }, 'ann'), /enter the model/);
  await as.set(T, { ai: { key: null, enabled: false } }, 'ann'); assert.equal(as.settings(T).ai.hasKey, false); assert.equal(as.aiLive(T), false);
  await as.set(T, { enabled: false }, 'ann'); await assert.rejects(as.ask(T, { question: 'add a person' }, guard), /switched off/);
});

test('with AI: the answer is worded by the service, a drafted rule is checked by the same parser, and nothing about people is sent', async () => {
  const { as, ps, calls, say, svc } = setup(); await as.set(T, { ai: { enabled: true, key: KEY } }, 'ann');
  say({ text: 'Open the day and add the missing time.', topics: ['correct-day', 'nope', 'hotlist'], rule: null });
  const a = await as.ask(T, { question: 'Zebedee forgot to clock out', tab: 'tna', history: [{ role: 'assistant', content: 'stray' }, { role: 'user', content: 'hello' }, { role: 'assistant', content: 'Hi.' }] }, guard);
  assert.equal(a.by, 'ai'); assert.equal(a.text, 'Open the day and add the missing time.'); assert.deepEqual(a.topics.map(t => t.id), ['correct-day', 'hotlist']);
  const c = calls[0]; assert.equal(c.url, 'https://api.anthropic.com/v1/messages'); assert.equal(c.headers['x-api-key'], KEY); assert.equal(c.headers['anthropic-version'], '2023-06-01'); assert.equal(c.body.model, 'claude-sonnet-5-5');
  assert.deepEqual(c.body.messages.map((m: any) => m.role), ['user', 'assistant', 'user'], 'the conversation starts with the user'); assert.match(c.body.system, /The user is on the screen "tna"/); assert.match(c.body.system, /R5 = Rate 5/); assert.match(c.body.system, /PERM = Permission to be away \(counts as permission\)/);
  const sent = JSON.stringify(c.body).replace('Zebedee forgot to clock out', ''); for (const secret of ['Quuxworthy', 'Zebedee', 'E77123', '8001015009087', KEY]) assert.equal(sent.includes(secret), false, secret);
  // a rule from a description
  say('Here you go:\n```json\n' + JSON.stringify({ text: 'This sends the hours over the standard day to Rate 5.', topics: [], rule: { name: 'Rate 5', category: 'r5', quantity: 'max(0, worked - standard)', when: 'not prev.absentNoPermission', mode: 'move', from: 'any', explanation: 'I took "the prior day" as the previous day the person was due to work.' } }) + '\n```');
  const b = await as.ask(T, { question: 'rate 5 is all the hours worked for the day in excess of the standard hours, if the employee was not absent the prior day without permission' }, admin);
  assert.equal(b.draft!.quantity, 'max(0, worked - standard)'); assert.equal(b.draft!.when, 'not prev.absentNoPermission'); assert.equal(b.draft!.category, 'R5'); assert.ok(b.draft!.categoryId); assert.deepEqual(b.draft!.problems, []); assert.equal(b.topics[0].id, 'pay-rules'); assert.match(b.draft!.explanation, /previous day the person was due to work/);
  assert.equal(ps.settings(T).rules.length, 0, 'a draft is never saved by the assistant');
  // a draft that would not run is shown with what is wrong, never silently accepted
  say({ text: 'Try this.', topics: ['pay-rules'], rule: { name: 'Bad', category: 'R9', quantity: 'process.exit(1)', when: 'worked', mode: 'move' } });
  const bad = (await as.ask(T, { question: 'rate 9 is hours worked over standard on a holiday' }, admin)).draft!; assert.equal(bad.categoryId, undefined); assert.equal(bad.problems.length, 3); assert.match(bad.problems.join(' '), /not a function that can be used/); assert.match(bad.problems.join(' '), /no hour category "R9"/);
  // someone who is not an administrator gets no draft
  say({ text: 'It can be done.', topics: [], rule: { name: 'x', category: 'R5', quantity: '1h', when: '' } }); const g = await as.ask(T, { question: 'make rate 5 one hour of pay for every shift worked' }, guard); assert.equal(g.draft, undefined); assert.match(g.text, /administrator writes pay rate rules/);
  // the service fails, or answers in the wrong form: the built-in answer, with the reason
  say({}, 401); const f = await as.ask(T, { question: 'add a person' }, guard); assert.equal(f.by, 'built-in'); assert.equal(f.topics[0].id, 'add-person'); assert.match(f.notice!, /refused the question \(401\): bad key\. This is the built-in answer/);
  say('I am not JSON'); assert.match((await as.ask(T, { question: 'add a person' }, guard)).notice!, /did not answer in the form asked for/);
  as.fetch = (async () => { throw new Error('getaddrinfo ENOTFOUND'); }) as any; assert.match((await as.ask(T, { question: 'add a person' }, guard)).notice!, /could not be reached/);
  const audit = svc.store.findAudit(T, { action: 'assistant.ai' }).rows; assert.equal(audit.length, 4); assert.equal(JSON.stringify(audit).includes('forgot'), false, 'the audit trail records that AI was used, not what was asked');
  // the other format
  as.fetch = (async (_u: any, init: any) => { calls.push({ url: String(_u), headers: init.headers, body: JSON.parse(init.body) }); return new Response(JSON.stringify({ choices: [{ message: { content: '{"text":"Yes.","topics":["report"],"rule":null}' } }] })); }) as any;
  await as.set(T, { ai: { format: 'openai', model: 'm-1' } }, 'ann'); const o = await as.ask(T, { question: 'run a report' }, guard); assert.equal(o.by, 'ai'); assert.equal(o.topics[0].id, 'report'); const last = calls[calls.length - 1]; assert.equal(last.headers.authorization, 'Bearer ' + KEY); assert.equal(last.body.messages[0].role, 'system');
});

test('API: anyone signed in may ask, also a view-only user; only an administrator changes the settings, saves rules, and API keys stay out', async t => {
  const { svc, as, ps, hours } = setup();
  const auth = new (await import('../src/auth.ts')).AuthService(svc.store); await auth.createAdmin(T, 'boss', 'Correct-Horse-Battery-9', 'admin'); await auth.createAdmin(T, 'looker', 'Correct-Horse-Battery-9', 'viewer');
  const server = createApi(svc, { auth, tna: (ps as any).tna, hours, payscripts: ps, assistant: as } as any); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, toks: Record<string, string> = { adm: (await auth.login(T, 'boss', 'Correct-Horse-Battery-9')).token!, view: (await auth.login(T, 'looker', 'Correct-Horse-Battery-9')).token! }, call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(base + p, { method: m, headers: { authorization: 'Bearer ' + toks[tok], 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() as any }; };
  const home = await call('view', 'GET', '/api/assistant?tab=people'); assert.equal(home.status, 200); assert.equal(home.body.enabled, true); assert.equal(home.body.ai, false); assert.equal(home.body.topics[0].tab, 'people');
  const ask = await call('view', 'POST', '/api/assistant/ask', { question: 'how do I add a person' }); assert.equal(ask.status, 200); assert.equal(ask.body.topics[0].id, 'add-person');
  assert.equal((await call('view', 'GET', '/api/assistant/settings')).status, 403); assert.equal((await call('view', 'POST', '/api/assistant/settings', { enabled: false })).status, 403);
  const set = await call('adm', 'POST', '/api/assistant/settings', { ai: { enabled: true, key: KEY } }); assert.equal(set.status, 200); assert.equal(set.body.live, true); assert.equal(JSON.stringify(set.body).includes(KEY), false);
  // pay rate rules
  const cat = hours.settings(T).categories[0].id, rule = { name: 'Rate 5', categoryId: cat, quantity: 'max(0, worked - standard)', when: 'not prev.absentNoPermission' };
  const got = await call('view', 'GET', '/api/tna/payscripts'); assert.equal(got.status, 200); assert.equal(got.body.canEdit, false); assert.ok(got.body.reference.variables.length > 10); assert.deepEqual(got.body.rules, []);
  assert.equal((await call('view', 'POST', '/api/tna/payscripts', { rules: [rule] })).status, 403);
  assert.deepEqual((await call('adm', 'POST', '/api/tna/payscripts/check', { quantity: 'worked -', when: '' })).body.errors.map((e: any) => e.field), ['quantity']);
  const bad = await call('adm', 'POST', '/api/tna/payscripts', { rules: [{ ...rule, quantity: 'fetch("x")' }] }); assert.equal(bad.status, 400); assert.match(bad.body.error, /not a function that can be used/);
  const ok = await call('adm', 'POST', '/api/tna/payscripts', { enabled: true, rules: [rule] }); assert.equal(ok.status, 200); assert.equal(ok.body.rules.length, 1); assert.equal(ok.body.enabled, true);
});

test('the screens: the assistant is on every screen, its settings sit under AI, and the rule editor under Time Register', async () => {
  const ui = (await import('node:fs')).readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  assert.match(ui, /<button id="as-fab"[^>]*hidden/); assert.match(ui, /<section id="as-panel"[^>]*hidden role="dialog"/); assert.match(ui, /id === 'ai-card' \|\| id === 'as-card' \? 'ai'/);
  assert.match(ui, /id: 'ps-card'/); assert.match(ui, /'Permission to be away'/); assert.match(ui, /window\.asDraft = d; tab = 'settings'; setCat = 'tna'/, 'a draft is handed to the editor, never saved by the panel');
  assert.match(ui, /asLoaded = false; asInfo = null; asTurns = \[\]/, 'signing out clears the conversation');
  assert.doesNotMatch(ui.slice(ui.indexOf('function asPaint'), ui.indexOf('async function render()')), /innerHTML/, 'answers are put on the page as text, never as markup');
});

test('the assistant knows about messages', () => { assert.equal(match('how do I send a notice to all users')[0].topic.id, 'message-users'); assert.equal(match('tell users about a rule change')[0].topic.id, 'message-users'); });
