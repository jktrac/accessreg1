// The MCP endpoint: how a client's AI assistant asks TracRegisterOne questions.
//
// One URL (/mcp), POST only, JSON in and JSON out. It speaks the current stateless revision of the Model Context Protocol
// (2026-07-28: every request carries its own version, no handshake) and also answers assistants that still open with the
// older "initialize" handshake, so one endpoint serves both.
//
// Read-only. Every call is made as the user type behind the key: its screens, its sites and areas, the client's licence.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { AiService, AiPrincipal } from './ai.ts';
import { REPORT_DEFS, runReport, reportTable, siteOffset, type ReportService, type ReportParams } from './reports.ts';
import type { TnaService } from './tna.ts';
import type { AreaMonitor } from './areas.ts';
import type { LicenceService } from './licence.ts';
import { rightsOf } from './roles.ts';
import { Scope, isScoped } from './scope.ts';

export const MODERN = '2026-07-28';
/** Handshake-based revisions still answered, newest first. */
export const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26'];
const META = 'io.modelcontextprotocol/';
const E = { parse: -32700, invalid: -32600, method: -32601, params: -32602, headerMismatch: -32020, version: -32022 };
const MAX_BODY = 256_000;

export interface McpDeps { svc: AccessService; ai: AiService; reports: ReportService; tna?: TnaService; areas?: AreaMonitor; licence?: LicenceService; version: string; /** Browser origins allowed to call the endpoint. Server-to-server calls send no Origin and need none. */ origins?: string[]; /** With sign-in (oauth.ts) on: this server's own /mcp address, which a token must have been issued for, and where an assistant reads how to sign in. */ resource?: string; resourceMetadata?: string }
class RpcError extends Error { code: number; http: number; data?: unknown; constructor(code: number, message: string, http = 200, data?: unknown) { super(message); this.code = code; this.http = http; this.data = data; } }

interface Ctx { p: AiPrincipal; deps: McpDeps; scope?: Scope; now: number }
const view = (c: Ctx, area: string) => !c.p.access || rightsOf(area, c.p.access[area]).includes('v');
const module = (c: Ctx, f: string) => !c.deps.licence?.enabled || c.deps.licence.has(c.p.tenant, f, c.now);
const need = (c: Ctx, ...areas: string[]) => { for (const a of areas) if (!view(c, a)) throw new HttpError(403, `The user type behind this key (${c.p.roleName}) does not include that information.`); };
const limitOf = (c: Ctx) => c.scope && { deviceIds: c.scope.deviceIds, personIds: c.scope.personIds };
const intArg = (v: unknown, dflt: number, max: number) => { const n = v === undefined ? dflt : Number(v); if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'limit must be a whole number of 1 or more'); return Math.min(n, max); };

/** The reports this key may run. */
function reportsFor(c: Ctx): string[] {
  if (!view(c, 'reports')) return [];
  return Object.entries(REPORT_DEFS).filter(([k, d]) => !d.admin                       // never the people details report: it holds ID numbers
    && (!k.startsWith('tna.') || (!!c.deps.tna && module(c, 'tna') && view(c, 'tna')))
    && !k.startsWith('shift.')                                                         // the roster reports are not offered to an AI assistant yet
    && (!k.startsWith('apb') || (!!c.deps.areas && module(c, 'apbreports'))) && (k !== 'alarms' || module(c, 'emap'))).map(([k]) => k);
}
/** "2026-12-01" means that whole day in site time; anything else must be a full date and time. */
function instant(v: unknown, end: boolean, off: number, what: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const s = String(v), day = /^\d{4}-\d\d-\d\d$/.test(s), t = Date.parse(day ? s + (end ? 'T23:59:59.999Z' : 'T00:00:00Z') : s);
  if (Number.isNaN(t)) throw new HttpError(400, `${what} must be a date such as 2026-12-01`);
  return new Date(day ? t - off * 60_000 : t).toISOString();
}

interface Tool { name: string; title: string; description: string; inputSchema: any; on: (c: Ctx) => boolean; run: (c: Ctx, a: any) => Promise<unknown> | unknown; summary?: (a: any) => Record<string, unknown> }
const obj = (properties: Record<string, unknown> = {}, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const TOOLS: Tool[] = [
  { name: 'who_is_on_site', title: 'Who is on site', description: 'People who have entered and not yet left, with the area they are in and since when. Counts only people seen at an entry reader in the last 16 hours.',
    inputSchema: obj({ area: { type: 'string', description: 'Only this area' } }), on: c => view(c, 'reports') || view(c, 'dashboard'),
    run: (c, a) => {
      const r = runReport({ store: c.deps.svc.store, reports: c.deps.reports }, c.p.tenant, 'onsite', {}, c.now, limitOf(c)), t = reportTable(c.deps.svc.store, c.p.tenant, r), ai = t.columns.indexOf('Area');
      const rows = a.area ? t.rows.filter(x => x[ai] === String(a.area)) : t.rows;
      return { count: rows.length, columns: t.columns, rows: rows.slice(0, 500), times: t.zone };
    } },
  { name: 'list_reports', title: 'List reports', description: 'The reports this connection can run with run_report, what each needs (a period, a number of days, or nothing) and which filters it takes.',
    inputSchema: obj(), on: c => view(c, 'reports'),
    run: c => ({ reports: reportsFor(c).map(k => ({ report: k, name: REPORT_DEFS[k].label, needs: REPORT_DEFS[k].needs === 'now' || REPORT_DEFS[k].needs === 'none' ? 'nothing' : REPORT_DEFS[k].needs, filters: REPORT_DEFS[k].filters.map(f => ARG_OF[f] ?? f) })) }) },
  { name: 'run_report', title: 'Run a report', description: 'Run one report and return its rows. Use list_reports first to see what is available. Dates are in the site\'s own time. Returns at most 200 rows per call; use offset for more.',
    inputSchema: obj({ report: { type: 'string', description: 'Report key from list_reports, for example transactions, tna.late or apb' },
      from: { type: 'string', description: 'Start of the period, YYYY-MM-DD (default: 7 days ago)' }, to: { type: 'string', description: 'End of the period, YYYY-MM-DD, inclusive (default: now)' },
      days: { type: 'integer', description: 'For reports that need a number of days (expiry, inactivity)' },
      department: { type: 'string' }, company: { type: 'string' }, branch: { type: 'string' }, person_type: { type: 'string', enum: ['employee', 'contractor', 'visitor'] },
      person_id: { type: 'string', description: 'A person id from find_people' }, terminal_id: { type: 'string', description: 'A terminal id from list_terminals' }, area: { type: 'string' },
      event: { type: 'string', enum: ['access_granted', 'access_denied', 'antipassback', 'area_full'] }, limit: { type: 'integer', description: '1 to 200, default 50' }, offset: { type: 'integer', description: 'Rows to skip, default 0' } }, ['report']),
    on: c => view(c, 'reports'), summary: a => ({ report: a.report }),
    run: (c, a) => {
      need(c, 'reports'); const key = String(a.report ?? '');
      if (!reportsFor(c).includes(key)) throw new HttpError(404, `There is no report "${key}" on this connection. Use list_reports to see what is available.`);
      const store = c.deps.svc.store, off = siteOffset(store, c.p.tenant);
      if (c.scope && ((a.person_id && !c.scope.hasPerson(String(a.person_id))) || (a.terminal_id && !c.scope.hasDevice(String(a.terminal_id))))) throw new HttpError(404, 'That person or terminal was not found.');
      const p: ReportParams = { from: instant(a.from, false, off, 'from'), to: instant(a.to, true, off, 'to'), days: a.days === undefined ? undefined : Number(a.days), department: a.department, company: a.company, branch: a.branch,
        personKind: a.person_type, userId: a.person_id, deviceId: a.terminal_id, areaId: a.area, type: a.event };
      const r = runReport({ store, reports: c.deps.reports, tna: c.deps.tna, areas: c.deps.areas }, c.p.tenant, key, p, c.now, limitOf(c)), t = reportTable(store, c.p.tenant, r);
      const limit = intArg(a.limit, 50, 200), offset = Math.max(0, Math.floor(Number(a.offset ?? 0)) || 0);
      return { report: r.label, period: r.from && r.to ? { from: r.from, to: r.to } : undefined, filters: r.filters, total_rows: t.rows.length, offset, columns: t.columns, rows: t.rows.slice(offset, offset + limit), more: offset + limit < t.rows.length, times: t.zone };
    } },
  { name: 'find_people', title: 'Find people', description: 'Search people by name, employee number, user number, department or company. Returns who they are and their status. It never returns ID numbers, addresses, phone numbers or email addresses.',
    inputSchema: obj({ query: { type: 'string', description: 'Part of a name, a number, a department or a company. Empty lists everyone.' }, limit: { type: 'integer', description: '1 to 50, default 20' } }), on: c => view(c, 'people'),
    run: (c, a) => {
      need(c, 'people'); const store = c.deps.svc.store, q = String(a.query ?? '').trim().toLowerCase(), groups = new Map(store.listGroups(c.p.tenant).map(g => [g.id, g.name]));
      const hits = store.listPeople(c.p.tenant).filter(p => (!c.scope || c.scope.hasPerson(p.id)) && (!q || [p.firstName, p.lastName, `${p.firstName} ${p.lastName}`, p.knownAs, p.employeeNo, p.userNo, p.department, p.company, p.branch].some(v => (v ?? '').toLowerCase().includes(q))));
      return { total: hits.length, people: hits.slice(0, intArg(a.limit, 20, 50)).map(p => ({ id: p.id, name: `${p.firstName} ${p.lastName}`.trim(), employee_no: p.employeeNo ?? '', user_no: p.userNo ?? '', type: p.kind, status: p.status,
        department: p.department ?? '', company: p.company ?? '', branch: p.branch ?? '', position: p.position ?? '', access_groups: p.accessGroupIds.map(g => groups.get(g)).filter(Boolean) })) };
    } },
  { name: 'list_terminals', title: 'List terminals', description: 'The access terminals (readers) with their area, direction and whether each is online.',
    inputSchema: obj(), on: c => view(c, 'devices'),
    run: async c => { need(c, 'devices'); const all = (await c.deps.svc.deviceStatuses(c.p.tenant)).filter(d => !c.scope || c.scope.hasDevice(d.id)) as any[];
      return { terminals: all.map(d => ({ id: d.id, name: d.name, area: d.areaId ?? '', direction: d.direction === 'in' ? 'entry' : d.direction === 'out' ? 'exit' : 'time & attendance clock', site: d.siteId ?? '',
        state: d.checking ? 'checking' : d.online ? ((d.issues ?? []).length ? 'online, needs attention' : 'online') : 'offline', issues: d.issues ?? [] })) }; } },
  { name: 'recent_events', title: 'Recent events', description: 'The latest events at the terminals, newest first: access granted or refused, anti-passback breaches, alarms.',
    inputSchema: obj({ limit: { type: 'integer', description: '1 to 100, default 25' }, event: { type: 'string', description: 'Only this kind, for example access_denied' } }), on: c => view(c, 'events'),
    run: (c, a) => { need(c, 'events'); const store = c.deps.svc.store, off = siteOffset(store, c.p.tenant), dn = new Map(store.listDevices(c.p.tenant).map(d => [d.id, d.name])), pn = new Map(store.listPeople(c.p.tenant).map(x => [x.id, `${x.firstName} ${x.lastName}`.trim()]));
      const ev = store.events(c.p.tenant, 5000).filter(e => (!c.scope || c.scope.hasDevice(e.deviceId)) && (!a.event || e.type === String(a.event)) && e.type !== 'apb_reset').slice(0, intArg(a.limit, 25, 100));
      return { events: ev.map(e => ({ time: new Date(Date.parse(e.time) + off * 60_000).toISOString().slice(0, 16).replace('T', ' '), terminal: dn.get(e.deviceId) ?? e.deviceId, area: e.areaId ?? '', direction: e.direction ?? '', event: e.type.replace(/_/g, ' '),
        person: e.userId ? pn.get(e.userId) ?? 'someone no longer on the system' : '', detail: e.reason ?? '' })) }; } },
];
/** Filter names as the tools call them. */
const ARG_OF: Record<string, string> = { userId: 'person_id', deviceId: 'terminal_id', areaId: 'area', type: 'event', personKind: 'person_type' };

const serverInfo = (d: McpDeps) => ({ name: 'tracregisterone', title: 'TracRegisterOne', version: d.version });
const INSTRUCTIONS = 'TracRegisterOne is an access control and time & attendance system. This connection is read-only: it can look up who is on site, people, terminals, events and reports, and cannot change anything. '
  + 'It sees only what the user type behind its key may see. Dates and times are in the site\'s own time zone, given with each answer. Start with list_reports to see which reports exist.';
const listed = (c: Ctx) => TOOLS.filter(t => t.on(c)).map(t => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } }));

async function callTool(c: Ctx, presented: string, params: any) {
  const tool = TOOLS.find(t => t.name === params?.name);
  if (!tool || !tool.on(c)) throw new RpcError(E.params, `Unknown tool: ${String(params?.name ?? '')}`);
  const args = params.arguments ?? {};
  if (typeof args !== 'object' || Array.isArray(args)) throw new RpcError(E.params, 'arguments must be an object');
  const extra = Object.keys(args).find(k => !(k in tool.inputSchema.properties)); if (extra) throw new RpcError(E.params, `Unknown argument "${extra}" for ${tool.name}`);
  try {
    const out = await tool.run(c, args);
    c.deps.ai.used(presented, c.p, tool.name, tool.summary?.(args) ?? {}, c.now);
    return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: false };
  } catch (e: any) {
    if (!(e instanceof HttpError)) throw e;                             // a refusal or a bad argument is an answer the assistant can read and act on, not a protocol failure
    c.deps.ai.used(presented, c.p, tool.name, { ...(tool.summary?.(args) ?? {}), refused: e.message }, c.now);   // what was asked for and refused belongs on the trail too
    return { content: [{ type: 'text', text: e.message }], isError: true };
  }
}

function readRaw(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => { const chunks: Buffer[] = []; let size = 0;
    req.on('data', (ch: Buffer) => { size += ch.length; if (size > MAX_BODY) { reject(new HttpError(413, 'request too large')); req.destroy(); } else chunks.push(ch); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))); req.on('error', reject); });
}
const header = (req: IncomingMessage, name: string) => { const v = req.headers[name]; return Array.isArray(v) ? v[0] : v; };
/** Header values that are not plain text arrive as =?base64?...?= */
const decoded = (v: string) => { const m = /^=\?base64\?(.*)\?=$/.exec(v); return m ? Buffer.from(m[1], 'base64').toString('utf8') : v; };

export async function handleMcp(req: IncomingMessage, res: ServerResponse, deps: McpDeps): Promise<void> {
  const send = (status: number, body?: unknown, extra: Record<string, string> = {}) => { res.writeHead(status, { ...(body === undefined ? {} : { 'content-type': 'application/json' }), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra }); res.end(body === undefined ? undefined : JSON.stringify(body)); };
  const fail = (id: unknown, code: number, message: string, http: number, data?: unknown) => send(http, { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } });
  if (req.method !== 'POST') return send(405, { error: 'Use POST.' }, { allow: 'POST' });
  // A web page in someone's browser must not be able to drive this endpoint: a browser always says where a request comes from.
  const origin = header(req, 'origin');
  if (origin && !(deps.origins ?? []).includes(origin) && (() => { try { return new URL(origin).host !== header(req, 'host'); } catch { return true; } })()) return send(403, { error: 'This origin is not allowed.' });
  const auth = header(req, 'authorization'), presented = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : header(req, 'x-api-key');
  let p: AiPrincipal;
  try { p = deps.ai.authenticate(presented, Date.now(), deps.resource); }
  catch (e: any) {
    const st = e instanceof HttpError ? e.status : 500;
    // A 401 tells an assistant that can sign in where to find out how. One with a bad or expired token is told so, and renews it.
    const challenge = deps.resourceMetadata ? `Bearer resource_metadata="${deps.resourceMetadata}", scope="read"` + (presented ? ', error="invalid_token"' : '') : 'Bearer realm="TracRegisterOne"';
    return send(st, { error: st === 500 ? 'internal error' : e.message }, st === 401 ? { 'www-authenticate': challenge } : {});
  }

  if (Number(header(req, 'content-length') ?? 0) > MAX_BODY) { req.resume(); return send(413, { error: 'request too large' }); } // said up front: answer without reading it
  let msg: any;
  try { msg = JSON.parse(await readRaw(req)); } catch (e: any) { return e instanceof HttpError ? send(e.status, { error: e.message }) : fail(null, E.parse, 'The request is not valid JSON.', 400); }
  if (Array.isArray(msg)) return fail(null, E.invalid, 'Send one request at a time.', 400);
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(msg?.id, E.invalid, 'Not a JSON-RPC 2.0 request.', 400);
  const id = msg.id, method: string = msg.method, params = msg.params ?? {}, meta = params._meta ?? {};
  const hv = header(req, 'mcp-protocol-version'), mv = meta[META + 'protocolVersion'];
  const legacy = method === 'initialize' || method.startsWith('notifications/') || (mv === undefined && (!hv || LEGACY.includes(hv)));
  const c: Ctx = { p, deps, scope: isScoped(p.scope) ? new Scope(deps.svc.store, p.tenant, p.scope) : undefined, now: Date.now() };
  if (id === undefined) return send(202);                               // a notification: nothing to answer
  try {
    if (legacy) {
      // ---- assistants that open with the initialize handshake (protocol revisions up to 2025-11-25)
      const ok = (result: unknown) => send(200, { jsonrpc: '2.0', id, result });
      if (method === 'initialize') return ok({ protocolVersion: LEGACY.includes(params.protocolVersion) ? params.protocolVersion : LEGACY[0], capabilities: { tools: { listChanged: false } }, serverInfo: serverInfo(deps), instructions: INSTRUCTIONS });
      if (method === 'ping') return ok({});
      if (method === 'tools/list') return ok({ tools: listed(c) });
      if (method === 'tools/call') return ok(await callTool(c, presented!, params));
      return fail(id, E.method, `Method not found: ${method}`, 200);
    }
    // ---- the current revision: every request stands alone and says which version it speaks, in the body and in the headers
    if (!hv || mv === undefined) return fail(id, E.headerMismatch, 'Header mismatch: the MCP-Protocol-Version header and the protocolVersion in _meta are both required.', 400);
    if (hv !== mv) return fail(id, E.headerMismatch, `Header mismatch: MCP-Protocol-Version header value '${hv}' does not match body value '${mv}'`, 400);
    if (hv !== MODERN) return fail(id, E.version, 'Unsupported protocol version', 400, { supported: [MODERN, ...LEGACY], requested: hv });
    const hm = header(req, 'mcp-method');
    if (hm !== method) return fail(id, E.headerMismatch, hm ? `Header mismatch: Mcp-Method header value '${hm}' does not match body value '${method}'` : 'Header mismatch: the Mcp-Method header is required.', 400);
    if (method === 'tools/call') { const hn = header(req, 'mcp-name'); if (hn === undefined || decoded(hn) !== params.name) return fail(id, E.headerMismatch, hn === undefined ? 'Header mismatch: the Mcp-Name header is required.' : `Header mismatch: Mcp-Name header value '${decoded(hn)}' does not match body value '${String(params.name)}'`, 400); }
    const info = { [META + 'serverInfo']: serverInfo(deps) };
    const ok = (result: Record<string, unknown>) => send(200, { jsonrpc: '2.0', id, result: { resultType: 'complete', ...result, _meta: info } });
    if (method === 'server/discover') return ok({ supportedVersions: [MODERN, ...LEGACY], capabilities: { tools: {} }, instructions: INSTRUCTIONS, ttlMs: 300_000, cacheScope: 'private' });
    if (method === 'tools/list') return ok({ tools: listed(c), ttlMs: 60_000, cacheScope: 'private' });    // private: the list depends on the key's user type
    if (method === 'tools/call') return ok(await callTool(c, presented!, params));
    return fail(id, E.method, `Method not found: ${method}`, 404);
  } catch (e: any) {
    if (e instanceof RpcError) return fail(id, e.code, e.message, legacy ? 200 : e.http === 200 ? 400 : e.http, e.data);
    console.error('mcp error', e); return fail(id, -32603, 'Internal error', legacy ? 200 : 500);
  }
}
