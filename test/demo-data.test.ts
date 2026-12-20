import { ShiftRegisterService } from '../src/shiftreg.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { TnaService } from '../src/tna.ts';
import { ReportService, REPORT_DEFS, runReport } from '../src/reports.ts';
import { AreaMonitor } from '../src/areas.ts';
import { AlarmService } from '../src/alarms.ts';
import { VisitService } from '../src/visits.ts';

test('the demonstration data: 500 employees, 100 terminals, 90 days, two users of every type, and rows in every report', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'ardemo-')), 'demo.db'), KEY = 'demo-data-key-not-a-secret';
  const out = execFileSync(process.execPath, ['--no-warnings', 'scripts/demo-data.ts', file], { encoding: 'utf8', env: { ...process.env, ACCESSCTL_SECRET_KEY: KEY, DEMO_PASSWORD: '' } }); assert.match(out, /Done in \d+ seconds/);
  const store = new Store(file, KEY), svc = new AccessService(store, { async driverFor() { throw new Error('none'); } } as any), auth = new AuthService(store); auth.isPlatform = t => t === 'supplier';
  const people = store.listPeople('demo'), by = (f: (p: any) => boolean) => people.filter(f).length;
  assert.equal(by(p => p.kind === 'employee'), 500); assert.equal(by(p => p.kind === 'contractor' && /^C\d/.test(p.employeeNo ?? '')), 60); assert.equal(store.listDevices('demo').length, 100);
  // every state a person can be in
  for (const [what, n] of [['active', by(p => p.status === 'active')], ['suspended by hand or automatically', by(p => p.status === 'suspended')], ['suspended for no activity', by(p => p.autoSuspended?.kind === 'inactive')], ['on leave now', by(p => p.autoSuspended?.kind === 'leave')],
    ['leave booked', by(p => (p.suspensions ?? []).length > 0)], ['block list', by(p => p.status === 'blacklist')], ['deleted but kept', by(p => p.status === 'deleted')], ['hosts', by(p => p.canHost)], ['visitors', by(p => p.kind === 'visitor')],
    ['with a profile', by(p => p.profileId)], ['with a roster', by(p => (p.profileRoster ?? []).length > 0)], ['left out of anti-passback', by(p => p.apbExempt)], ['access ending', by(p => p.expiresAt)]] as const) assert.ok(n >= 3, `${what}: ${n}`);
  assert.ok(people.some(p => store.credentialsOf('demo', p.id).some(c => c.suspendedAt)), 'a card suspended because it was not used');
  // 90 days of transactions, of every kind
  const first = new Date(Date.now() - 91 * 86_400_000).toISOString(), evs = store.eventsBetween('demo', first, new Date().toISOString()), kinds = new Set(evs.map(e => e.type));
  assert.ok(evs.length > 150_000, String(evs.length)); for (const k of ['access_granted', 'access_denied', 'antipassback', 'blocklist', 'door_forced', 'door_held_open', 'tamper', 'device_offline']) assert.ok(kinds.has(k as any), k);
  assert.ok(new Set(evs.map(e => e.time.slice(0, 10))).size >= 89, 'a transaction on every day'); assert.ok(new Set(evs.map(e => e.deviceId)).size === 100, 'every terminal was used');
  assert.ok(new Set(evs.filter(e => e.type === 'access_denied').map(e => e.reason)).size >= 3, 'refusals for several reasons');
  // at least two users of every type (there is one account owner by design), and two of each custom type
  const count = new Map<string, number>(); for (const a of auth.listAdmins('demo')) count.set(a.typeLabel, (count.get(a.typeLabel) ?? 0) + 1);
  for (const t of ['System admin', 'System operator', 'Receptionist', 'System user', 'System support', 'Security guard', 'Host', 'HR officer', 'Durban site manager', 'Auditor (view only)']) assert.ok((count.get(t) ?? 0) >= 2, `${t}: ${count.get(t)} (have ${[...count.keys()].join(', ')})`);
  assert.equal(auth.listAdmins('demo').filter(a => a.owner).length, 1);
  const sup = new Map<string, number>(); for (const a of auth.listAdmins('supplier')) sup.set(a.typeLabel, (sup.get(a.typeLabel) ?? 0) + 1);
  for (const t of ['Platform owner', 'Platform administrator', 'Platform technician']) assert.ok((sup.get(t) ?? 0) >= 2, `${t}: ${sup.get(t)} (have ${[...sup.keys()].join(', ')})`);
  // every report has something to show
  const tna = new TnaService(svc), reports = new ReportService(store), areas = new AreaMonitor(svc, reports), alarms = new AlarmService(svc); void new VisitService(svc, KEY);
  const from = new Date(Date.now() - 30 * 86_400_000).toISOString(), to = new Date().toISOString();
  const shiftreg = new ShiftRegisterService(svc, tna), empty: string[] = [];
  for (const key of Object.keys(REPORT_DEFS)) { const r = runReport({ store, reports, tna, areas, alarms, compliance: svc.compliance, shiftreg } as any, 'demo', key, { from, to, days: 30 } as any); if (!r.rows.length) empty.push(key); }
  assert.deepEqual(empty, [], 'every report has rows in the demonstration');
  assert.ok(alarms.list('demo', {}, 5000).length > 40); assert.ok(alarms.list('demo', { open: true }, 5000).length > 0, 'some alarms still open');
  const visitStates = new Set((store.listVisits('demo') as any[]).map(v => v.status)); for (const s of ['invited', 'checked_in', 'checked_out', 'cancelled', 'expired']) assert.ok(visitStates.has(s), `${s} (have ${[...visitStates].join(', ')})`);
  assert.ok(svc.holidays.list('demo').length > 20); assert.ok(store.listEmaps('demo').length === 4);
});
