import { IdCardService } from './idcards.ts';
import { VirdiDriver, virdiHub } from './drivers/virdi.ts';
import { SelfEnrolService } from './selfenrol.ts';
import { RollCallService } from './rollcall.ts';
import { InOutService } from './inout.ts';
import { StaffInviteService } from './invites.ts';
import { MeetingRoomService } from './meetings.ts';
import { PreRegService } from './prereg.ts';
import { WebhookService } from './webhooks.ts';
import { ApiKeyService } from './apikeys.ts';
import { PrivacyService } from './privacy.ts';
import { Store } from './store.ts';
import { readFileSync } from 'node:fs';
import { AccessService } from './service.ts';
import { createApi } from './api/server.ts';
import { DriverRegistry } from './drivers/driver.ts';
import { LocalDriverHost } from './drivers/host.ts';
import { SimulatorDriver } from './drivers/simulator.ts';
import { UfaceDriver } from './drivers/uface.ts';
import { AuthService } from './auth.ts';
import { AgentHub, CompositeHost } from './agent/hub.ts';
import { randomBytes } from 'node:crypto';
import { VisitService } from './visits.ts';
import { ReportService } from './reports.ts';
import { TnaService } from './tna.ts';
import { PayPeriodService } from './payperiods.ts';
import { HourCategoryService } from './hourcats.ts';
import { NoteService } from './notes.ts';
import { RecognitionService } from './recognise.ts';
import { PayFormatService } from './payformats.ts';
import { JobCostService } from './jobcost.ts';
import { PersonRuleService } from './personrules.ts';
import { PayScriptService } from './payscript.ts';
import { lead } from './ha.ts';
import { PlatformOps } from './platformops.ts';
import { StructureService } from './structure.ts';
import { ReportWriter } from './reportwriter.ts';
import { AssistantService } from './assistant.ts';
import { MessageService } from './messages.ts';
import { ReportUseService } from './reportuse.ts';
import { ShiftRegisterService } from './shiftreg.ts';
import { SelfService } from './me.ts';
import { AlertService } from './alerts.ts';
import { ReportScheduler } from './schedules.ts';
import { AreaMonitor } from './areas.ts';
import { BackupJob } from './backup.ts';
import { TenantBackups } from './tenantbackup.ts';
import { isPgUrl } from './pg.ts';
import { LicenceService } from './licence.ts';
import { AiService } from './ai.ts';
import { WhatsAppService } from './whatsapp.ts';
import { TelegramService } from './telegram.ts';
import { EmapService } from './emap.ts';
import { AlarmService, ALARM_EVENTS } from './alarms.ts';
import { LifecycleService } from './lifecycle.ts';
import { ProfileService } from './profiles.ts';
import { OAuthService, checkPublicUrl } from './oauth.ts';
import { SsoService } from './sso.ts';
import { dirname, join } from 'node:path';

// Configuration comes from the environment. No default token outside demo mode.
const demo = process.env.ACCESSCTL_DEMO === '1';
const port = Number(process.env.PORT ?? 8080);
// Where the data is kept: an SQLite file (ACCESSCTL_DB=/path/file.db), or PostgreSQL (ACCESSCTL_DATABASE_URL=postgres://user:password@host:5432/database).
const dbPath = process.env.ACCESSCTL_DATABASE_URL ?? process.env.ACCESSCTL_DB ?? ':memory:', onPg = isPgUrl(dbPath);
const appVersion = (() => { try { return String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? ''); } catch { return ''; } })();
// Redundancy (ACCESSCTL_HA=1, PostgreSQL only): wait here as a standby until this copy is the active one. Nothing below runs on a standby.
if (process.env.ACCESSCTL_HA === '1' && !onPg) { console.error('ACCESSCTL_HA=1 needs PostgreSQL (ACCESSCTL_DATABASE_URL): an SQLite file can be opened by one server only.'); process.exit(1); }
const ha = process.env.ACCESSCTL_HA === '1' ? await lead(dbPath, port, appVersion) : undefined;
const tokens: Record<string, string> = {};
for (const pair of (process.env.ACCESSCTL_TOKENS ?? '').split(',').filter(Boolean)) {
  const [tok, tenant] = pair.split(':'); if (tok && tenant) tokens[tok] = tenant;
}
if (demo && !Object.keys(tokens).length) tokens['demo-token'] = 'demo';

const registry = new DriverRegistry();
registry.register('simulator', () => new SimulatorDriver());
registry.register('uface', () => new UfaceDriver());
registry.register('virdi', () => new VirdiDriver());   // VIRDI terminals call in on port 9870 (ACCESSCTL_VIRDI_PORT); the listener starts with the first VIRDI terminal on file // Uni-Ubi uFace over LAN HTTP; other vendors register here as they are built
const localHost = new LocalDriverHost(registry);
// Secret for QR passes, ID-number hashes and encryption of stored secrets (cards, photos, terminal passwords, 2FA).
// It must never change for an existing database: stored secrets could no longer be read.
let secret = process.env.ACCESSCTL_SECRET_KEY ?? '';
if (!secret) {
  if (!demo) { console.error('Set ACCESSCTL_SECRET_KEY to a long random string (at least 16 characters). Keep it safe and never change it: it encrypts stored card numbers, photos and terminal passwords, and protects QR passes and blacklist hashes.'); process.exit(1); }
  secret = randomBytes(24).toString('hex'); console.log('Demo mode: using a temporary secret key (passes and blacklist hashes will not survive a restart).');
}
let store: Store;
try { store = new Store(dbPath, process.env.ACCESSCTL_SECRET_KEY || undefined); } // demo mode without a key stores plainly
catch (e: any) { console.error(String(e?.message ?? e)); process.exit(1); }
if (store.pg) { const c = store.pg.config, i = store.pg.info(); console.log(`database: PostgreSQL ${i.version} at ${c.host}:${c.port}/${c.database}${c.schema ? ' (schema ' + c.schema + ')' : ''}, connection ${i.encrypted ? 'encrypted' : 'NOT encrypted'}${i.encrypted && c.ssl !== 'verify-full' ? ' (the server\'s certificate is not checked: use sslmode=verify-full for that)' : ''}`); }
try { const n = store.encryptExisting(); if (n) console.log(`Encrypted ${n} stored value(s) that were saved before encryption was on.`);
  const m = store.rekeyToClientKeys(); if (m) console.log(`Moved ${m} protected value(s) to their client's own key.`); }
catch (e: any) { console.error(String(e?.message ?? e)); process.exit(1); }
const hub = new AgentHub(store);
const host = new CompositeHost(store, hub, localHost); // devices at a site with an agent go through the agent
const svc = new AccessService(store, host);
// VIRDI terminals call in. Their listener port, and what to do the first time a terminal's hardware address is seen: put it on file.
if (process.env.ACCESSCTL_VIRDI_PORT) virdiHub.port = Number(process.env.ACCESSCTL_VIRDI_PORT);
virdiHub.load = device => { try { return JSON.parse(store.getSetting(device.tenantId, 'virdi.sent.' + device.id) ?? '{}'); } catch { return {}; } };
virdiHub.save = (device, sent) => store.setSetting(device.tenantId, 'virdi.sent.' + device.id, JSON.stringify(sent));
virdiHub.onLearn = (device, mac) => { const d = store.listDevices(device.tenantId).find(x => x.id === device.id); if (!d) return; store.saveDevice({ ...d, options: { ...(d.options ?? {}), mac } }); store.audit(device.tenantId, 'system', 'device.mac_learnt', { id: d.id, mac }); };
setTimeout(() => { for (const t of store.tenants()) if (store.listDevices(t).some(d => d.vendor === 'virdi')) svc.deviceStatuses(t).catch(() => { /* shown on the Devices screen */ }); }, 1000).unref();   // so that terminals already on file are expected from the start
const auth = new AuthService(store, { requireTotpForAdmins: process.env.ACCESSCTL_REQUIRE_2FA === '1' });

// First admin: ACCESSCTL_BOOTSTRAP="tenant:username:password" (only used while the tenant has no admins).
const boot = process.env.ACCESSCTL_BOOTSTRAP?.split(':');
if (boot && boot.length >= 3 && !store.countAdmins(boot[0])) {
  try { await auth.createAdmin(boot[0], boot[1], boot.slice(2).join(':'), 'admin', 'bootstrap'); }
  catch (e: any) { console.error(`ACCESSCTL_BOOTSTRAP could not create the first admin: ${e?.message ?? e}`); process.exit(1); }
}
if (demo && !store.countAdmins('demo')) {
  const pw = process.env.ACCESSCTL_DEMO_PASSWORD ?? `Demo-${randomBytes(6).toString('hex')}!x`;
  await auth.createAdmin('demo', 'admin', pw, 'admin', 'bootstrap');
  console.log(`Demo login -> tenant: demo  username: admin  password: ${pw}`);
}
if (!Object.keys(tokens).length && !store.countAdmins() && !demo) { // no admin in any tenant and no other way in
  console.error('No way to sign in. Set ACCESSCTL_BOOTSTRAP="tenant:username:password" (or ACCESSCTL_DEMO=1).'); process.exit(1);
}

const visits = new VisitService(svc, secret);
// Email alerts. ACCESSCTL_SMTP_PUBLIC_ONLY=1 (recommended when hosting for several customers) refuses mail servers on private
// network addresses, so a customer's settings cannot be used to probe the hosting network.
const alerts = new AlertService(svc, { publicOnly: process.env.ACCESSCTL_SMTP_PUBLIC_ONLY === '1', allowLoopback: process.env.ACCESSCTL_SMTP_ALLOW_LOOPBACK === '1' });
visits.onNotify = (t, n) => alerts.visitorNotice(t, n);
visits.mailReady = t => !!alerts.mailSettings(t);
// site maps and the alarm panel
const emaps = new EmapService(store), alarmPanel = new AlarmService(svc), lifecycle = new LifecycleService(svc), profiles = new ProfileService(svc);
// WhatsApp notices to hosts: through the account's own sender, or the supplier's
const whatsapp = new WhatsAppService(store, { platformTenant: process.env.ACCESSCTL_PLATFORM });
visits.whatsapp = (t, host, kind, params, now) => whatsapp.hostNotice(t, host, kind, params, now);
const telegram = new TelegramService(store, { platformTenant: process.env.ACCESSCTL_PLATFORM }); visits.telegram = (t, host, kind, params, now) => telegram.hostNotice(t, host, kind, params, now);   // hosts are emailed about their visitors
const reports = new ReportService(store), tna = new TnaService(svc), shiftreg = new ShiftRegisterService(svc, tna); tna.roster = shiftreg; const pay = new PayPeriodService(svc, tna), hours = new HourCategoryService(svc, tna, pay), notes = new NoteService(svc, hours), recognise = new RecognitionService(svc, tna), payformats = new PayFormatService(svc, tna, pay, hours, notes), jobcost = new JobCostService(svc, tna, hours, pay); tna.recog = recognise;
payformats.jobcost = jobcost; jobcost.columns = t => payformats.settings(t).columns;
const payscripts = new PayScriptService(svc, tna, hours, notes); hours.scripts = payscripts;
const personRules = new PersonRuleService(svc, hours); tna.personRules = personRules; hours.personRules = personRules; pay.limitFor = (t, id, g, from, to) => personRules.limitFor(t, id, g, from, to);
shiftreg.notify = (t, subject, text) => { try { lifecycle.notify(t, 'roster_access', subject, text, []); } catch (e) { console.error('roster access notice error', e); } };
const areas = new AreaMonitor(svc, reports);
// Licensing is on when the supplier's own tenant is named. Its full admins are the super admins.
// Licence keys: the supplier's public key, from the environment or from licence-public.pem beside the program. Only used where there is no platform tenant.
const licencePublic = [process.env.ACCESSCTL_LICENCE_PUBLIC_KEY ?? '', (() => { try { return readFileSync(process.env.ACCESSCTL_LICENCE_PUBLIC_KEY_FILE ?? new URL('../licence-public.pem', import.meta.url), 'utf8'); } catch { return ''; } })()].filter(Boolean);
const licence = new LicenceService(store, process.env.ACCESSCTL_PLATFORM, { publicKeys: licencePublic });
const messages = new MessageService(store, process.env.ACCESSCTL_PLATFORM); messages.usersOf = t => auth.listAdmins(t).map(a => ({ username: a.username, type: a.type, typeLabel: a.typeLabel })); messages.clients = () => licence.overview().map(t => t.tenant);
svc.engine.everyone = t => licence.timeOnly(t);   // a Time Register level has no access control: every active person is on every terminal
if (licence.keyMode) console.log(`licensed by signed keys; installation ID ${licence.installId()}`);
const schedules = new ReportScheduler({ store, reports, tna, areas, compliance: svc.compliance, shiftreg }, t => !!alerts.mailSettings(t));
if (licence.enabled) { alerts.licensed = t => licence.has(t, 'alerts'); schedules.licensed = t => licence.has(t, 'schedules'); areas.licensed = t => licence.has(t, 'apb'); areas.licensedOccupancy = t => licence.has(t, 'occupancy'); whatsapp.licensed = t => licence.isPlatform(t) || licence.has(t, 'whatsapp'); alarmPanel.licensed = t => licence.isPlatform(t) || licence.has(t, 'emap'); }
// Employee self-service. A code or an answer goes by email when the person has one and a mail server is set up, else by Telegram when they have linked it.
const me = new SelfService(svc, shiftreg, async (t, p, subject, text) => {
  if (p.email && alerts.mailSettings(t)) { await alerts.sendNow(t, p.email, subject, text); return 'email'; }
  return telegram.sendText(t, p, `${subject}\n${text}`) ? 'Telegram' : undefined;
});
me.showCodes = demo;   // the demo has no mail server: it shows the code on screen. Never on a real system.
lifecycle.mailReady = t => !!alerts.mailSettings(t); if (licence.enabled) lifecycle.licensed = (t, mod) => licence.has(t, mod); telegram.licensed = t => licence.isPlatform(t) || licence.has(t, 'telegram');
if (licence.enabled) svc.limits = { person: t => licence.checkAdd(t, 'person'), device: t => licence.checkAdd(t, 'device') };
// A copy of the database once a day, beside it, newest 14 kept. ACCESSCTL_BACKUP=off switches it off (when the host makes its own backups).
// With PostgreSQL the built-in backup does not apply: back the database up with PostgreSQL's own tools (pg_dump, or the host's snapshots).
const backup = new BackupJob(onPg ? ':memory:' : dbPath, onPg ? '' : process.env.ACCESSCTL_BACKUP_DIR ?? (dbPath === ':memory:' ? '' : join(dirname(dbPath), 'backups')), Number(process.env.ACCESSCTL_BACKUP_KEEP ?? 14) || 14, !onPg && process.env.ACCESSCTL_BACKUP !== 'off');
if (onPg) console.log('backups: the built-in daily backup is for SQLite only. Back this database up with pg_dump or your host\'s snapshots.');

const ai = new AiService(store, licence);
const assistant = new AssistantService(svc, payscripts); assistant.allowedBySupplier = t => ai.allowedBySupplier(t);
const reportWriter = new ReportWriter(store); reportWriter.ai = { live: t => assistant.aiLive(t), call: (t, system, turns) => assistant.callText(t, system, turns) };   // reports drafted from a description use the assistant's AI service, when it is on
// Assistants that sign in rather than hold a key. ACCESSCTL_OAUTH=off removes it; ACCESSCTL_PUBLIC_URL is the address the world reaches this server at.
let publicUrl: string | undefined;
try { publicUrl = checkPublicUrl(process.env.ACCESSCTL_PUBLIC_URL); } catch (e: any) { console.error(e.message); process.exit(1); }
const sso = process.env.ACCESSCTL_SSO === 'off' ? undefined : new SsoService(store, auth, { allowPrivate: process.env.ACCESSCTL_SSO_ALLOW_PRIVATE ? process.env.ACCESSCTL_SSO_ALLOW_PRIVATE === '1' : !process.env.ACCESSCTL_PLATFORM });   // a supplier hosting many clients must not be pointed at its own network by one of them
if (sso && licence.enabled) sso.licensed = t => licence.isPlatform(t) || licence.has(t, 'sso');
const oauth = process.env.ACCESSCTL_OAUTH === 'off' ? undefined : new OAuthService(store, ai, auth, { publicUrl, documents: process.env.ACCESSCTL_OAUTH_CIMD !== 'off' });
// Emergency roll call, webhooks, API keys and privacy requests.
const rollcall = new RollCallService(svc, reports), webhooks = new WebhookService(svc, { allowPrivate: process.env.ACCESSCTL_WEBHOOKS_ALLOW_PRIVATE ? process.env.ACCESSCTL_WEBHOOKS_ALLOW_PRIVATE === '1' : !process.env.ACCESSCTL_PLATFORM });   // a supplier hosting many clients keeps their webhooks off its own network
const apikeys = new ApiKeyService(store), privacy = new PrivacyService(svc);
const invites = new StaffInviteService(svc); invites.standardGroup = t => visits.getVisitorGroup(t); invites.tell = (t, guest, subject, text) => { if (guest.email) alerts.sendNow(t, guest.email, subject, text).catch(() => undefined); };
const prereg = new PreRegService(svc, secret); prereg.baseUrl = publicUrl; prereg.mail = (t, to, subject, text) => alerts.sendNow(t, to, subject, text); visits.gate = (t, v) => prereg.blocks(t, v); visits.cardFor = (t, v) => prereg.cardFor(t, v); prereg.checkIn = (t, id, now) => visits.checkIn(t, id, {}, 'pre-registration', now); visits.onInvite = (t, v, email) => { void prereg.invited(t, v, email); };
const meetings = new MeetingRoomService(svc); meetings.visitors = { invite: (t, input, actor, now) => visits.invite(t, input, actor, now), cancel: (t, id, actor) => visits.cancel(t, id, actor), get: (t, id) => store.getVisit(t, id), setPlace: (t, id, place) => { const v = store.getVisit(t, id); if (v) store.saveVisit(t, { ...v, place }); } }; if (licence.enabled) meetings.licensed = t => licence.isPlatform(t) || licence.has(t, 'meetings');
const inout = new InOutService(svc); inout.account = (t, u) => { const a = store.getAdmin(t, u); return a ? { email: a.email } : undefined; }; inout.mail = (t, to, subject, text) => alerts.sendNow(t, to, subject, text);
if (licence.enabled) inout.licensed = t => licence.isPlatform(t) || licence.has(t, 'board');
const selfenrol = new SelfEnrolService(svc); selfenrol.visits = visits; if (licence.enabled) selfenrol.licensed = t => licence.isPlatform(t) || licence.has(t, 'selfenrol');
privacy.accountsOf = (t, id) => (store.listAdmins(t) as any[]).filter(a => a.personId === id || a.selfId === id).map(a => a.username); privacy.unlead = (t, id) => { svc.org.forget(t, id); pay.forget(t, id); recognise.forget(t, id); };
privacy.more = [{ key: 'hoursAddedByHand', copy: (t, id) => hours.copyOf(t, id), erase: (t, id) => hours.eraseOf(t, id) }, { key: 'employeeNotes', copy: (t, id) => notes.copyOf(t, id), erase: (t, id) => notes.eraseOf(t, id) }, { key: 'clockingsChangedByHand', copy: (t, id) => tna.handClockingsOf(t, id), erase: (t, id) => tna.eraseHandClockings(t, id) },
  { key: 'ownTimeRules', copy: (t, id) => personRules.copyOf(t, id), erase: (t, id) => personRules.eraseOf(t, id) },
  { key: 'jobCosting', copy: (t, id) => { const c = jobcost.copyOf(t, id); return c.usualActivity || c.days.length ? [c] : []; }, erase: (t, id) => jobcost.eraseOf(t, id) }];
rollcall.onChange = (t, what, r) => { webhooks.emit(t, 'rollcall.' + what, r); };
svc.compliance.onItem = (t, p, i) => { webhooks.emit(t, i.status === 'expired' ? 'certificate.expired' : 'certificate.due', { person: { id: p.id, name: `${p.firstName} ${p.lastName}`.trim(), employeeNo: p.employeeNo, department: p.department, branch: p.branch }, item: i.type, category: i.category, expires: i.expires, daysLeft: i.daysLeft, accessRefused: i.status === 'expired' && i.refuses }); };
if (licence.enabled) { rollcall.licensed = t => licence.isPlatform(t) || licence.has(t, 'rollcall'); webhooks.licensed = t => licence.isPlatform(t) || licence.has(t, 'webhooks'); apikeys.licensed = t => licence.isPlatform(t) || licence.has(t, 'api'); }
webhooks.start(store.tenants());
// A backup of each client on its own, encrypted with that client's own key, once a day. ACCESSCTL_EXPORT_DIR names the folder (default: client-backups
// beside a SQLite database; with PostgreSQL it must be set, and should be a folder both copies of the server can reach). "off" keeps none.
const exportDir = process.env.ACCESSCTL_EXPORT_DIR === 'off' ? '' : process.env.ACCESSCTL_EXPORT_DIR ?? (onPg || dbPath === ':memory:' ? '' : join(dirname(dbPath), 'client-backups'));
const clientBackups = new TenantBackups(store, exportDir, Number(process.env.ACCESSCTL_EXPORT_KEEP ?? 14) || 14, appVersion);
if (exportDir) console.log(clientBackups.ready ? `client backups: one encrypted file per client each day in ${clientBackups.dir}` : 'client backups: off, because they are encrypted and no ACCESSCTL_SECRET_KEY is set.');
// The supplier's side: required two-factor for its staff (ACCESSCTL_PLATFORM_2FA=1 makes it permanent), its audit trail, and the health screen.
const platformOps = process.env.ACCESSCTL_PLATFORM ? new PlatformOps(store, svc, licence, process.env.ACCESSCTL_PLATFORM, { version: appVersion, startedAt: Date.now(), ha,
  database: onPg ? 'PostgreSQL' : 'SQLite', dbPath: onPg ? undefined : dbPath, publicUrl: process.env.ACCESSCTL_PUBLIC_URL, force2fa: process.env.ACCESSCTL_PLATFORM_2FA === '1', https: /^https:/i.test(process.env.ACCESSCTL_PUBLIC_URL ?? ''), demo }, backup, clientBackups) : undefined;
const server = createApi(svc, {
  clientBackups, restart: () => { console.log('Restarting: a client was put back from a backup.'); setTimeout(() => { ha?.release(); process.exit(75); }, 400).unref(); },
  rollcall, inout, invites, meetings, prereg, webhooks, apikeys, privacy, selfenrol, idcards: new IdCardService(svc),
  tokens, auth, hub, visits, reports, tna, pay, hours, notes, recognise, payformats, jobcost, personRules, payscripts, assistant, messages, platformOps, reportUse: new ReportUseService(store), reportWriter, structure: new StructureService(store), shiftreg, me, alerts, schedules, areas, backup, licence, ai, oauth, sso, publicUrl, whatsapp, emaps, alarms: alarmPanel, lifecycle, profiles, telegram, mcpOrigins: (process.env.ACCESSCTL_MCP_ORIGINS ?? '').split(',').map(x => x.trim()).filter(Boolean),
  extra: demo ? async (req, url, tenant, body) => {
    // demo only: POST /api/sim/<deviceId>/swipe {card}
    const m = url.pathname.match(/^\/api\/sim\/([^/]+)\/swipe$/);
    if (m && req.method === 'POST') {
      const dev = svc.store.listDevices(tenant).find(d => d.id === m[1]);
      if (!dev) return { error: 'device not found' };
      const drv = await localHost.driverFor(dev) as SimulatorDriver;
      drv.presentCard(String(body.card ?? '')); return { ok: true };
    }
    // demo only: POST /api/sim/<deviceId>/event {type}  raises a door or terminal event (door_forced, tamper, ...) so the e-map and alarm panel can be tried without hardware
    const e = url.pathname.match(/^\/api\/sim\/([^/]+)\/event$/);
    if (e && req.method === 'POST') {
      const dev = svc.store.listDevices(tenant).find(d => d.id === e[1]);
      if (!dev) return { error: 'device not found' };
      if (!(String(body.type) in ALARM_EVENTS)) return { error: 'type must be one of: ' + Object.keys(ALARM_EVENTS).join(', ') };
      svc.ingestEvent(tenant, { deviceId: dev.id, deviceEventId: 'sim-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7), time: new Date().toISOString(), type: body.type as never, reason: 'simulated' }); return { ok: true };
    }
    return undefined;
  } : undefined,
});

if (demo) {
  const t = Object.values(tokens)[0];
  if (store.listDevices(t).length) {
    // A database that already has data (for example one built by scripts/demo-data.ts): simulated terminals start empty, so everyone is sent to them again.
    for (const d of store.listDevices(t)) if (d.vendor === 'simulator') svc.engine.resend(t, d.id);
  } else {
  svc.addDevice(t, { id: 'front', name: 'Front Gate (in)', vendor: 'simulator', host: '10.0.0.10', direction: 'in' });
  svc.addDevice(t, { id: 'dock', name: 'Loading Dock (out)', vendor: 'simulator', host: '10.0.0.11', direction: 'out' });
  const office = svc.saveSchedule(t, { name: 'Office hours', windows: [{ days: [1, 2, 3, 4, 5], start: '08:00', end: '17:00' }] });
  const staff = svc.saveGroup(t, { name: 'Office staff', areaIds: ['office'], scheduleId: office.id });
  svc.updateDevice(t, 'front', { areaId: 'office' });
  const guests = svc.saveGroup(t, { name: 'Visitors', areaIds: ['office'], scheduleId: office.id });
  visits.setVisitorGroup(t, guests.id);
  const p = svc.savePerson(t, { firstName: 'Thandi', lastName: 'Nkosi', employeeNo: 'E1001', accessGroupIds: [staff.id] });
  svc.addCredential(t, p.id, { type: 'card', value: '0004521' });
  }
}

setInterval(() => { try { store.purgeSessions(); } catch (e) { console.error('session purge error', e); } for (const t of store.tenants()) { try { visits.expire(t); svc.sweepExpiries(t); svc.purgeBiometrics(t); store.scrubCardNumbers(t, { before: new Date(Date.now() - 7 * 86_400_000).toISOString() }); } catch (e) { console.error('expiry sweep error', e); } } }, 60_000).unref();

setInterval(() => { svc.pollLogs().catch(e => console.error('log poll error', e)); }, 5000).unref();

setInterval(() => { svc.syncClocks().catch(e => console.error('clock sync error', e)); }, 12 * 3600_000).unref(); // terminals with a zone set

setInterval(() => { alerts.pump().catch(e => console.error('email error', e)); }, 10_000).unref();
setInterval(() => { telegram.poll().catch(e => console.error('telegram error', e)); }, 5_000).unref();
setInterval(() => { whatsapp.pump().catch(e => console.error('whatsapp error', e)); }, 10_000).unref();
const clientBackupTick = () => { try { const n = clientBackups.tick([...new Set([...store.tenants(), ...licence.overview().map((t: any) => t.tenant), ...(process.env.ACCESSCTL_PLATFORM ? [process.env.ACCESSCTL_PLATFORM] : [])])]); if (n) console.log(`client backups: ${n} made`); } catch (e) { console.error('client backup error', e); } };
setTimeout(clientBackupTick, 45_000).unref(); setInterval(clientBackupTick, 3_600_000).unref();
setTimeout(() => backup.tick(), 30_000).unref(); setInterval(() => backup.tick(), 3_600_000).unref(); // soon after start, then a look every hour
setInterval(() => { try { areas.check(); } catch (e) { console.error('area rule error', e); } }, 10_000).unref(); // anti-passback and occupancy limits
setInterval(() => { profiles.applyAll(); shiftreg.accessTickAll(); invites.tickAll(); prereg.tickAll(); meetings.syncAll().then(() => meetings.tickAll()).catch(e => console.error('meeting room error', e)); try { svc.engine.newDay(); } catch (e) { console.error('new day error', e); } }, 60_000).unref();            // roster entries whose date has come
// certificates and permits: once a day, tell terminals and people what has come due or run out. Managers and supervisors hear about their own people.
svc.compliance.mail = (t, subject, text, extraTo, now) => { lifecycle.notify(t, 'compliance', subject, text, extraTo, now); };
if (licence.enabled) svc.compliance.licensed = t => licence.isPlatform(t) || licence.has(t, 'compliance');
const complianceTick = () => svc.compliance.tick(store.tenants(), Date.now(), t => p => { const l = svc.org.leadsOf(t, p); return [...l.managers, ...l.supervisors]; });
setTimeout(complianceTick, 20_000).unref(); setInterval(complianceTick, 10 * 60_000).unref();
setInterval(() => { try { lifecycle.sweep(); } catch (e) { console.error('suspension sweep error', e); } }, 5 * 60_000).unref(); // leave starts and ends; people and methods without activity once an hour
setInterval(() => { try { schedules.tick(); } catch (e) { console.error('scheduled report error', e); } }, 30_000).unref();
setInterval(() => { alerts.checkDevices().catch(e => console.error('device check error', e)); try { store.purgeEmails(Date.now() - 30 * 86_400_000); } catch { /* next round */ } }, 60_000).unref();

// background sync loop + graceful shutdown
const timer = setInterval(() => { if (svc.engine.busy) return; svc.engine.runOnce().catch(e => console.error('sync error', e)); }, 2000);
server.listen(port, () => console.log(`accessctl listening on :${port}${demo ? ' (DEMO MODE: simulated devices)' : ''}`));
const stop = () => { clearInterval(timer); webhooks.stop(); ha?.release(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };   // the lock is given up first, so a standby takes over at once
process.on('SIGINT', stop); process.on('SIGTERM', stop);
