import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { VisitService } from '../src/visits.ts';
import { LicenceService } from '../src/licence.ts';
import { TelegramService, type TgCall } from '../src/telegram.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const PW = 'Correct-Horse-Battery-9', TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0';
/** A stand-in for Telegram: remembers what was sent, and hands out the updates a test queues. */
function fakeTelegram() {
  const sent: { chat: number | string; text: string }[] = [], updates: any[] = []; let id = 100; const blocked = new Set<string>();
  const call: TgCall = async (token, method, body: any) => {
    if (token !== TOKEN) return { ok: false, error_code: 401, description: 'Unauthorized' };
    if (method === 'getMe') return { ok: true, result: { username: 'TracTechAccessBot' } };
    if (method === 'getUpdates') return { ok: true, result: updates.filter(u => u.update_id >= body.offset) };
    if (method === 'sendMessage') { if (blocked.has(String(body.chat_id))) return { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }; sent.push({ chat: body.chat_id, text: body.text }); return { ok: true, result: {} }; }
    return { ok: false, description: 'unknown method' };
  };
  const says = (chat: number, text: string, type = 'private') => updates.push({ update_id: ++id, message: { text, chat: { id: chat, type }, from: { first_name: 'Hana', last_name: 'Host' } } });
  return { call, sent, says, blocked };
}

test('Telegram notices: a bot is set up, a host joins by a personal link, and gets the visitor notices there', async t => {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), lic = new LicenceService(store, 'supplier'), visits = new VisitService(svc, 'a-secret-key-of-enough-length');
  const fake = fakeTelegram(), tg = new TelegramService(store, { platformTenant: 'supplier', call: fake.call }); tg.licensed = x => lic.isPlatform(x) || lic.has(x, 'telegram'); visits.telegram = (tn, h, kind, params, now) => tg.hostNotice(tn, h, kind, params, now);
  await auth.createAdmin('supplier', 'root', PW, 'admin'); await auth.createAdmin('acme', 'boss', PW, 'admin'); await auth.createAdmin('acme', 'oper', PW, 'operator'); lic.set('acme', { level: 'enterprise' });
  const server = createApi(svc, { auth, licence: lic, visits, telegram: tg, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (ten: string, u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: ten, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const root = await login('supplier', 'root'), boss = await login('acme', 'boss'), oper = await login('acme', 'oper');
  const g = svc.saveGroup('acme', { name: 'Visitors', areaIds: ['lobby'] }); visits.setVisitorGroup('acme', g.id);
  const hana = svc.savePerson('acme', { firstName: 'Hana', lastName: 'Host', email: 'hana@example.com', canHost: true });
  // nothing until a bot exists; a wrong token is refused with what to do; the token is never shown again
  assert.match((await call(oper, 'POST', `people/${hana.id}/telegram`)).json.error, /No Telegram bot is set up yet/);
  assert.match((await call(root, 'POST', 'settings/telegram/bot', { token: 'hello' })).json.error, /does not look like a bot token/);
  assert.match((await call(root, 'POST', 'settings/telegram/bot', { token: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw9' })).json.error, /Telegram did not accept that token: Unauthorized/);
  const set = await call(root, 'POST', 'settings/telegram/bot', { token: TOKEN }); assert.deepEqual([set.status, set.json.own, JSON.stringify(set.json).includes('AAHdq')], [200, { configured: true, username: 'TracTechAccessBot' }, false]);
  // the supplier's bot serves the client; the client switches the notices on
  const view = (await call(boss, 'GET', 'settings/telegram')).json; assert.deepEqual([view.own, view.bot, view.settings, view.notReady], [{ configured: false }, { username: 'TracTechAccessBot', via: 'supplier' }, { enabled: false, doors: false }, 'Telegram notices are switched off']);
  assert.equal((await call(oper, 'POST', 'settings/telegram', { enabled: true })).status, 403); assert.equal((await call(boss, 'POST', 'settings/telegram', { enabled: true })).json.notReady, null);
  // a personal link for the host; a new one replaces the old
  const l1 = (await call(oper, 'POST', `people/${hana.id}/telegram`)).json, l2 = (await call(oper, 'POST', `people/${hana.id}/telegram`)).json;
  assert.match(l2.url, /^https:\/\/t\.me\/TracTechAccessBot\?start=[A-Za-z0-9_-]{20,}$/); assert.deepEqual([l2.validDays, l1.url !== l2.url], [14, true]);
  const code = (u: string) => u.split('start=')[1];
  // before she joins: the notice says why Telegram was not used
  const book = async () => { const v = visits.invite('acme', { firstName: 'Vera', lastName: 'Visitor', hostPersonId: hana.id, purpose: 'Meeting', expectedFrom: new Date(Date.now() - 60_000).toISOString(), expectedTo: new Date(Date.now() + 3_600_000).toISOString() }, 'oper'); visits.checkIn('acme', v.visit.id, {}, 'oper'); return v.visit; };
  await book(); assert.match(store.listNotifications('acme')[0].status, /Telegram not sent: the host has not linked Telegram/);
  // the old link no longer works; the new one does, from a private chat only
  fake.says(555, '/start ' + code(l1.url)); fake.says(-900, '/start ' + code(l2.url), 'group'); assert.deepEqual(await tg.poll(), { linked: 0, sent: 0, failed: 0 }); assert.match(fake.sent.at(-1)!.text, /no longer valid/);
  fake.says(555, '/start ' + code(l2.url)); assert.equal((await tg.poll()).linked, 1);
  assert.deepEqual([store.getPerson('acme', hana.id)!.telegramChatId, store.getPerson('acme', hana.id)!.telegramName, fake.sent.at(-1)], ['555', 'Hana Host', { chat: 555, text: 'Thank you, Hana. You will now get TracRegisterOne notices about your visitors here. Send /stop to end them.' }]);
  assert.equal((await tg.poll()).linked, 0, 'an update is handled once'); fake.says(555, '/start ' + code(l2.url)); await tg.poll(); assert.match(fake.sent.at(-1)!.text, /no longer valid/, 'a link works once');
  // a visitor checks in: she is told on Telegram
  await book(); assert.match(store.listNotifications('acme')[0].status, /Telegram queued/); assert.deepEqual(await tg.poll(), { linked: 0, sent: 1, failed: 0 });
  assert.deepEqual([fake.sent.at(-1)!.chat, /^TracRegisterOne: your visitor Vera Visitor has arrived and checked in at .+\. Please meet them at reception\.$/.test(fake.sent.at(-1)!.text)], ['555', true]);
  assert.deepEqual((await call(boss, 'GET', 'settings/telegram')).json.log.map((x: any) => [x.to, x.result]), [['Hana Host', 'sent']]);
  // a test message, and something else typed at the bot
  assert.equal((await call(oper, 'POST', `people/${hana.id}/telegram/test`)).status, 200); await tg.poll(); assert.match(fake.sent.at(-1)!.text, /this is a test message/);
  fake.says(555, 'hello?'); await tg.poll(); assert.match(fake.sent.at(-1)!.text, /only sends notices/);
  // she blocks the bot: the log says so, and nothing is retried for ever
  fake.blocked.add('555'); await book(); assert.deepEqual(await tg.poll(), { linked: 0, sent: 0, failed: 1 }); assert.match(tg.log('acme')[0].result, /has blocked the bot or ended the chat/); fake.blocked.clear();
  // /stop from her side ends it; so does Unlink from ours
  fake.says(555, '/stop'); await tg.poll(); assert.deepEqual([store.getPerson('acme', hana.id)!.telegramChatId, fake.sent.at(-1)!.text], [undefined, 'You will get no more notices here.']);
  const l3 = (await call(oper, 'POST', `people/${hana.id}/telegram`)).json; fake.says(555, '/start ' + code(l3.url)); await tg.poll(); assert.equal((await call(oper, 'DELETE', `people/${hana.id}/telegram`)).status, 200); assert.equal(store.getPerson('acme', hana.id)!.telegramChatId, undefined);
  // not in the licence: refused by name, and no notices
  lic.set('acme', { level: 'standard' }); assert.match((await call(oper, 'POST', `people/${hana.id}/telegram`)).json.error, /Telegram notices to hosts is not part of your licence \(Standard\)/); assert.equal(tg.hostNotice('acme', store.getPerson('acme', hana.id)!, 'arrived', ['V', '10:00']), undefined);
});
