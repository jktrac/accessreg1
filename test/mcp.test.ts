import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService } from '../src/reports.ts';
import { TnaService } from '../src/tna.ts';
import { AreaMonitor } from '../src/areas.ts';
import { LicenceService } from '../src/licence.ts';
import { AiService } from '../src/ai.ts';
import { RoleService, AREAS } from '../src/roles.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const PW = 'Correct-Horse-Battery-9', T = 'acme';
async function setup(t: any) {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), reports = new ReportService(store), tna = new TnaService(svc), areas = new AreaMonitor(svc, reports);
  const licence = new LicenceService(store, 'supplier'), ai = new AiService(store, licence), roles = new RoleService(store);
  svc.addDevice(T, { id: 'cptIn', name: 'CPT In', vendor: 'simulator', host: 'h', areaId: 'cpt', direction: 'in' });
  svc.addDevice(T, { id: 'dbnIn', name: 'DBN In', vendor: 'simulator', host: 'h', areaId: 'dbn', direction: 'in' });
  const gC = svc.saveGroup(T, { name: 'Cape Town', areaIds: ['cpt'] }), gD = svc.saveGroup(T, { name: 'Durban', areaIds: ['dbn'] });
  const cara = svc.savePerson(T, { firstName: 'Cara', lastName: 'Jacobs', employeeNo: 'E1', department: 'Sales', accessGroupIds: [gC.id], idNumber: '8001015009087', phone: '0821234567', email: 'cara@example.co.za' });
  const dan = svc.savePerson(T, { firstName: 'Dan', lastName: 'Naidoo', employeeNo: 'E2', department: 'Stores', accessGroupIds: [gD.id] });
  let n = 0; const ev = (dev: string, p: { id: string } | undefined, minsAgo: number, type: any = 'access_granted') => svc.ingestEvent(T, { deviceId: dev, deviceEventId: String(++n), time: new Date(Date.now() - minsAgo * 60_000).toISOString(), type, userId: p?.id, credentialType: 'card', cardNumber: p ? undefined : '99887766' });
  ev('cptIn', cara, 30); ev('dbnIn', dan, 20); ev('cptIn', undefined, 10, 'access_denied');
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'oper', PW, 'operator'); await auth.createAdmin('supplier', 'super', PW, 'admin');
  const server = createApi(svc, { auth, reports, tna, areas, licence, ai }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = async (tenant: string, u: string) => ((await (await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant, username: u, password: PW }) })).json()) as any).token as string;
  const api = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(base + '/api/' + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  let id = 0;
  /** A request in the current (stateless) revision, with the headers it requires. */
  const mcp = async (key: string | undefined, method: string, params: any = {}, over: { headers?: Record<string, string | undefined>; version?: string } = {}) => {
    const v = over.version ?? '2026-07-28', headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': v, 'mcp-method': method };
    if (key) headers.authorization = 'Bearer ' + key; if (method === 'tools/call') headers['mcp-name'] = params.name;
    for (const [k, val] of Object.entries(over.headers ?? {})) if (val === undefined) delete headers[k]; else headers[k] = val;
    const r = await fetch(base + '/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': v, 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }) });
    return { status: r.status, headers: r.headers, json: (await r.json().catch(() => undefined)) as any };
  };
  const tool = async (key: string, name: string, args: any = {}) => { const r = await mcp(key, 'tools/call', { name, arguments: args }); return { status: r.status, error: r.json?.error, isError: r.json?.result?.isError, out: r.json?.result?.structuredContent, text: r.json?.result?.content?.[0]?.text as string }; };
  return { store, svc, licence, ai, roles, base, login, api, mcp, tool, cara, dan, gC, gD };
}

test('AI connection: both switches are needed, either side can close it, and a key is shown once and stored as a hash', async t => {
  const { store, licence, api, login, mcp, tool } = await setup(t), boss = await login(T, 'boss'), oper = await login(T, 'oper'), sa = await login('supplier', 'super');
  assert.equal((await api(oper, 'GET', 'ai')).status, 403, 'only the client\'s admins manage it');
  // first knock missing: the client cannot switch it on
  licence.set(T, { level: 'enterprise' });
  assert.deepEqual((({ allowedBySupplier, enabled, live }) => [allowedBySupplier, enabled, live])((await api(boss, 'GET', 'ai')).json), [false, false, false]);
  assert.match((await api(boss, 'POST', 'ai', { enabled: true })).json.error, /Your supplier has not enabled AI connections/);
  // the supplier allows it; still nothing works until the client's admin switches it on
  assert.equal((await api(sa, 'POST', `platform/tenants/${T}/licence`, { level: 'enterprise', ai: true })).status, 200);
  assert.match((await api(boss, 'POST', 'ai/keys', { name: 'Claude', role: 'viewer' })).json.error, /Switch the AI connection on/);
  assert.deepEqual((await api(boss, 'POST', 'ai', { enabled: true })).json, { enabled: true, live: true });
  for (const [bad, re] of [[{ name: 'x' }, /give the key a name/], [{ provider: 'skynet' }, /unknown assistant/], [{ role: 'admin' }, /choose the user type/], [{ role: 'nope' }, /choose the user type/]] as const)
    assert.match((await api(boss, 'POST', 'ai/keys', { ...{ name: 'Claude for the ops team', provider: 'claude', role: 'viewer' }, ...(bad as any) })).json.error, re);
  const made = (await api(boss, 'POST', 'ai/keys', { name: 'Claude for the ops team', provider: 'claude', role: 'viewer' })).json, key: string = made.key;
  assert.match(key, /^ark_[A-Za-z0-9_-]{43}$/); assert.deepEqual([made.record.name, made.record.calls, made.record.hint.startsWith('ark_')], ['Claude for the ops team', 0, true]);
  const listed = (await api(boss, 'GET', 'ai')).json; assert.equal(listed.keys.length, 1); assert.ok(!JSON.stringify(listed).includes(key), 'the key is never shown again');
  assert.ok(!JSON.stringify((store as any).db.prepare('select * from ai_key').all()).includes(key.slice(4)), 'and only its hash is stored');
  assert.equal((await tool(key, 'who_is_on_site')).out.count, 2);
  // wrong, missing and malformed keys all get the same answer
  for (const k of [undefined, 'ark_' + 'A'.repeat(43), 'not-a-key', key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A')]) { const r = await mcp(k, 'tools/list'); assert.deepEqual([r.status, r.json.error, r.headers.get('www-authenticate')], [401, 'A valid key is required.', 'Bearer realm="Access Register"']); }
  assert.equal((await mcp(undefined, 'tools/list', {}, { headers: { 'x-api-key': key } })).status, 200, 'the key is also accepted in an x-api-key header');
  // the client closes its switch: at once
  await api(boss, 'POST', 'ai', { enabled: false }); assert.deepEqual([(await mcp(key, 'tools/list')).status, (await mcp(key, 'tools/list')).json.error], [403, 'The AI connection is switched off for this account.']);
  await api(boss, 'POST', 'ai', { enabled: true }); assert.equal((await mcp(key, 'tools/list')).status, 200);
  // the supplier closes its switch: at once, whatever the client has set
  await api(sa, 'POST', `platform/tenants/${T}/licence`, { level: 'enterprise', ai: false }); assert.equal((await mcp(key, 'tools/list')).status, 403);
  await api(sa, 'POST', `platform/tenants/${T}/licence`, { level: 'standard', ai: true }); assert.equal((await mcp(key, 'tools/list')).status, 403, 'allowed, but the level has no AI module');
  await api(sa, 'POST', `platform/tenants/${T}/licence`, { level: 'enterprise', ai: true, suspended: true }); assert.equal((await mcp(key, 'tools/list')).status, 403, 'a suspended licence stops it too');
  await api(sa, 'POST', `platform/tenants/${T}/licence`, { level: 'enterprise', ai: true }); assert.equal((await mcp(key, 'tools/list')).status, 200);
  // revoking one key
  assert.equal((await api(boss, 'DELETE', 'ai/keys/' + made.record.id)).status, 200); assert.equal((await mcp(key, 'tools/list')).status, 401); assert.equal((await api(boss, 'DELETE', 'ai/keys/' + made.record.id)).status, 404);
  const acts = store.auditLog(T).map((a: any) => a.action); for (const a of ['ai.enable', 'ai.disable', 'ai.key.create', 'ai.key.revoke', 'ai.call']) assert.ok(acts.includes(a), a);
});

test('MCP protocol: the current stateless revision with its required headers, and the older handshake, on one endpoint', async t => {
  const { licence, ai, base, mcp } = await setup(t); licence.set(T, { level: 'enterprise', ai: true }); ai.setEnabled(T, true); const key = ai.createKey(T, { name: 'Test', role: 'viewer' }).key;
  const d = await mcp(key, 'server/discover');
  assert.deepEqual([d.status, d.json.result.resultType, d.json.result.supportedVersions, d.json.result.capabilities, d.json.result.cacheScope, d.json.result.ttlMs > 0, d.json.result._meta['io.modelcontextprotocol/serverInfo'].name],
    [200, 'complete', ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'], { tools: {} }, 'private', true, 'access-register']);
  assert.match(d.json.result.instructions, /read-only/);
  const l = await mcp(key, 'tools/list'); assert.deepEqual([l.json.result.resultType, l.json.result.cacheScope, l.json.result.tools.map((x: any) => x.name)], ['complete', 'private', ['who_is_on_site', 'list_reports', 'run_report', 'find_people', 'list_terminals', 'recent_events']]);
  assert.ok(l.json.result.tools.every((x: any) => x.inputSchema.type === 'object' && x.annotations.readOnlyHint === true && x.description.length > 20));
  const c = await mcp(key, 'tools/call', { name: 'who_is_on_site', arguments: {} }); assert.deepEqual([c.status, c.json.result.resultType, c.json.result.isError, c.json.result.content[0].type, JSON.parse(c.json.result.content[0].text).count], [200, 'complete', false, 'text', 2]);
  // header rules of the current revision
  const err = (r: any) => [r.status, r.json.error.code];
  assert.deepEqual(err(await mcp(key, 'tools/list', {}, { headers: { 'mcp-method': undefined } })), [400, -32020]);
  assert.deepEqual(err(await mcp(key, 'tools/list', {}, { headers: { 'mcp-method': 'tools/call' } })), [400, -32020]);
  assert.deepEqual(err(await mcp(key, 'tools/list', {}, { headers: { 'mcp-protocol-version': undefined } })), [400, -32020]);
  assert.deepEqual(err(await mcp(key, 'tools/list', {}, { headers: { 'mcp-protocol-version': '2025-11-25' } })), [400, -32020], 'header and body disagree');
  assert.deepEqual(err(await mcp(key, 'tools/call', { name: 'who_is_on_site' }, { headers: { 'mcp-name': 'find_people' } })), [400, -32020]);
  assert.deepEqual(err(await mcp(key, 'tools/call', { name: 'who_is_on_site' }, { headers: { 'mcp-name': undefined } })), [400, -32020]);
  assert.equal((await mcp(key, 'tools/call', { name: 'who_is_on_site' }, { headers: { 'mcp-name': '=?base64?' + Buffer.from('who_is_on_site').toString('base64') + '?=' } })).status, 200, 'an encoded name header is decoded before comparing');
  const v = await mcp(key, 'tools/list', {}, { version: '2030-01-01' }); assert.deepEqual([v.status, v.json.error.code, v.json.error.data], [400, -32022, { supported: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'], requested: '2030-01-01' }]);
  assert.deepEqual(err(await mcp(key, 'resources/list')), [404, -32601]); assert.deepEqual(err(await mcp(key, 'tools/call', { name: 'delete_everything', arguments: {} })), [400, -32602]);
  assert.deepEqual(err(await mcp(key, 'tools/call', { name: 'find_people', arguments: { query: 'a', sql: 'drop' } })), [400, -32602]);
  // the transport's own rules
  const raw = (init: any) => fetch(base + '/mcp', init);
  assert.deepEqual([(await raw({ method: 'GET', headers: { authorization: 'Bearer ' + key } })).status, (await raw({ method: 'DELETE' })).status], [405, 405]);
  const post = async (body: string, headers: Record<string, string> = {}) => { const r = await raw({ method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', ...headers }, body }); return { status: r.status, json: (await r.json().catch(() => undefined)) as any }; };
  assert.deepEqual((({ status, json }) => [status, json.error.code])(await post('{not json')), [400, -32700]); assert.deepEqual((({ status, json }) => [status, json.error.code])(await post('[]')), [400, -32600]);
  assert.equal((await post(JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 }), { origin: 'https://evil.example' })).status, 403, 'a web page elsewhere cannot drive it');
  assert.equal((await post('x'.repeat(300_000))).status, 413);
  // an assistant that still opens with the handshake
  const init = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } } }));
  assert.deepEqual([init.status, init.json.result.protocolVersion, init.json.result.capabilities.tools, init.json.result.serverInfo.name, 'resultType' in init.json.result], [200, '2025-06-18', { listChanged: false }, 'access-register', false]);
  assert.equal((await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-01-01' } }))).json.result.protocolVersion, '2025-11-25', 'an unknown old version is answered with the newest handshake version');
  assert.equal((await raw({ method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).status, 202);
  const old = { 'mcp-protocol-version': '2025-06-18' };
  assert.deepEqual((await post(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }), old)).json, { jsonrpc: '2.0', id: 2, result: {} });
  assert.equal((await post(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }), old)).json.result.tools.length, 6);
  const oc = await post(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'who_is_on_site', arguments: {} } }), old); assert.deepEqual([oc.status, oc.json.result.structuredContent.count], [200, 2]);
  const un = await post(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'prompts/list' }), old); assert.deepEqual([un.status, un.json.error.code], [200, -32601]);
});

test('MCP tools: read-only answers shaped by the key\'s user type, its sites and areas, and the licence; nothing personal beyond names', async t => {
  const { store, licence, ai, roles, tool, mcp, cara, dan } = await setup(t); licence.set(T, { level: 'enterprise', ai: true }); ai.setEnabled(T, true);
  const all = ai.createKey(T, { name: 'Everything', role: 'viewer' }).key, none = Object.fromEntries(Object.keys(AREAS).map(k => [k, '']));
  // people: found by name or number; never ID numbers or contact details
  const f = await tool(all, 'find_people', { query: 'cara' }); assert.deepEqual([f.out.total, f.out.people[0].name, f.out.people[0].employee_no, f.out.people[0].department, f.out.people[0].access_groups], [1, 'Cara Jacobs', 'E1', 'Sales', ['Cape Town']]);
  assert.ok(!/8001015009087|0821234567|cara@example/.test(f.text), 'no ID number, phone or email');
  assert.equal((await tool(all, 'find_people', { query: 'E2' })).out.people[0].name, 'Dan Naidoo'); assert.equal((await tool(all, 'find_people', {})).out.total, 2);
  assert.match((await tool(all, 'find_people', { limit: 0 })).text, /limit must be/);
  // reports
  const lr = (await tool(all, 'list_reports')).out.reports.map((r: any) => r.report); assert.ok(lr.includes('transactions') && lr.includes('tna.late') && lr.includes('apb') && !lr.includes('masterfile'), 'the people details report is never offered');
  const today = new Date(Date.now() + 120 * 60_000).toISOString().slice(0, 10);
  const tr = await tool(all, 'run_report', { report: 'transactions', from: today, to: today }); assert.deepEqual([tr.out.report, tr.out.total_rows, tr.out.columns.slice(0, 3), tr.out.times, tr.out.more], ['Access history', 3, ['Time', 'Device', 'Area'], 'UTC+02:00', false]);
  assert.ok(!/99887766/.test(tr.text), 'an unknown card number is not handed out');
  assert.deepEqual((await tool(all, 'run_report', { report: 'transactions', event: 'access_denied' })).out.total_rows, 1);
  const pg = await tool(all, 'run_report', { report: 'transactions', limit: 2 }); assert.deepEqual([pg.out.rows.length, pg.out.more], [2, true]); assert.equal((await tool(all, 'run_report', { report: 'transactions', limit: 2, offset: 2 })).out.rows.length, 1);
  assert.deepEqual((await tool(all, 'run_report', { report: 'transactions', person_id: cara.id })).out.filters, ['Person: Cara Jacobs']);
  for (const [args, re] of [[{ report: 'masterfile' }, /no report "masterfile"/], [{ report: 'nope' }, /no report "nope"/], [{ report: 'transactions', from: 'last tuesday' }, /must be a date/], [{ report: 'transactions', from: '2026-12-10', to: '2026-12-01' }, /to is before from/]] as const) { const r = await tool(all, 'run_report', args); assert.ok(r.isError && re.test(r.text), JSON.stringify(args) + ' -> ' + r.text); }
  assert.deepEqual((await tool(all, 'list_terminals')).out.terminals.map((x: any) => [x.name, x.area, x.direction, x.state]), [['CPT In', 'cpt', 'entry', 'online'], ['DBN In', 'dbn', 'entry', 'online']]);
  const ev = (await tool(all, 'recent_events', { limit: 5 })).out.events; assert.deepEqual([ev.length, ev[0].event, ev[0].terminal, ev[2].person], [3, 'access denied', 'CPT In', 'Cara Jacobs']);
  assert.equal((await tool(all, 'who_is_on_site', { area: 'dbn' })).out.count, 1);

  // a key tied to a user type limited to Cape Town, without the People screen
  const cpt = roles.save(T, { name: 'CPT reports', access: { ...none, reports: 'v', devices: 'v', events: 'v' }, areas: ['cpt'] }), kc = ai.createKey(T, { name: 'CPT assistant', role: cpt.id }).key;
  assert.deepEqual((await mcp(kc, 'tools/list')).json.result.tools.map((x: any) => x.name), ['who_is_on_site', 'list_reports', 'run_report', 'list_terminals', 'recent_events'], 'find_people is not even listed');
  assert.deepEqual((({ status, error }) => [status, error.code])(await tool(kc, 'find_people', { query: 'a' })), [400, -32602]);
  assert.deepEqual((await tool(kc, 'who_is_on_site')).out.rows.map((r: string[]) => r[0]), ['Cara Jacobs']);
  assert.deepEqual((await tool(kc, 'list_terminals')).out.terminals.map((x: any) => x.name), ['CPT In']);
  assert.deepEqual((await tool(kc, 'recent_events')).out.events.map((e: any) => e.terminal), ['CPT In', 'CPT In']);
  assert.equal((await tool(kc, 'run_report', { report: 'transactions' })).out.total_rows, 2);
  assert.match((await tool(kc, 'run_report', { report: 'transactions', person_id: dan.id })).text, /was not found/); assert.match((await tool(kc, 'run_report', { report: 'transactions', terminal_id: 'dbnIn' })).text, /was not found/);
  assert.ok(!(await tool(kc, 'list_reports')).out.reports.some((r: any) => r.report.startsWith('tna.')), 'no T&A screen, no T&A reports');
  // the user type changes: the key follows at once; the user type is deleted: the key stops
  roles.save(T, { ...cpt, access: { ...none, events: 'v' } }); assert.deepEqual((await mcp(kc, 'tools/list')).json.result.tools.map((x: any) => x.name), ['recent_events']);
  store.setSetting(T, 'roles', '[]'); assert.equal((await mcp(kc, 'tools/list')).status, 403);
  // the licence: a level without time & attendance offers no T&A reports
  licence.set(T, { level: 'flexible', features: ['ai'], ai: true });
  const lr2 = (await tool(all, 'list_reports')).out.reports.map((r: any) => r.report); assert.ok(lr2.includes('transactions') && !lr2.some((k: string) => k.startsWith('tna.') || k.startsWith('apb')));
  assert.match((await tool(all, 'run_report', { report: 'tna.late' })).text, /no report "tna.late"/);
  // every call is on the client's audit trail, with the key's name and the tool
  const calls = store.auditLog(T).filter((a: any) => a.action === 'ai.call'); assert.ok(calls.length > 15 && calls.some((a: any) => a.actor === 'AI key: Everything' && JSON.stringify(a).includes('run_report') && JSON.stringify(a).includes('transactions')));
  assert.ok(ai.keys(T).find(k => k.name === 'Everything')!.calls > 10 && ai.keys(T).find(k => k.name === 'Everything')!.lastUsedAt);
});
