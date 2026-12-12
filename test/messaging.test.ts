import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { ReportService, runReport, reportTable } from '../src/reports.ts';
import { importPeople } from '../src/import.ts';
import { personFields } from '../src/validate.ts';
import { messagingList, messagingText, MESSAGING_APPS } from '../src/messaging.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';
import { readFileSync } from 'node:fs';

const T = 't';
test('messaging and social media contacts: a checked list on each person, in the people report and the import, never given to an assistant', () => {
  // what is accepted
  assert.deepEqual(messagingList([{ app: 'whatsapp', handle: ' +27 82 555 0101 ' }, { app: 'kakao', handle: 'ann_k' }, { app: 'telegram', handle: '' }, { app: 'other', name: 'Skype', handle: 'ann.able' }, { app: 'whatsapp', handle: '+27 82 555 0101' }]),
    [{ app: 'whatsapp', handle: '+27 82 555 0101' }, { app: 'kakao', handle: 'ann_k' }, { app: 'other', name: 'Skype', handle: 'ann.able' }], 'trimmed, blank rows dropped, the same one twice kept once');
  assert.deepEqual([messagingList([]), messagingList(null), messagingList([{ app: 'line', handle: '  ' }])], [undefined, undefined, undefined]);
  assert.deepEqual(messagingList([{ app: 'telegram', name: 'ignored', handle: 12345 }]), [{ app: 'telegram', handle: '12345' }]);
  for (const bad of ['whatsapp', [{ app: 'carrier-pigeon', handle: 'x' }], [{ handle: 'x' }], ['x'], [{ app: 'whatsapp', handle: 'x'.repeat(101) }], [{ app: 'whatsapp', handle: {} }], Array.from({ length: 11 }, (_, i) => ({ app: 'whatsapp', handle: 'n' + i }))]) assert.throws(() => messagingList(bad), /messaging|at most 10/, JSON.stringify(bad).slice(0, 60));
  for (const app of ['whatsapp', 'kakao', 'telegram', 'messenger']) assert.ok(app in MESSAGING_APPS);
  assert.equal(messagingText([{ app: 'whatsapp', handle: '082 555 0101' }, { app: 'kakao', handle: 'ann_k' }, { app: 'other', name: 'Skype', handle: 'ann.able' }, { app: 'other', handle: 'x' }]), 'WhatsApp: 082 555 0101; KakaoTalk: ann_k; Skype: ann.able; Other: x');
  assert.deepEqual(personFields({ messaging: [{ app: 'messenger', handle: 'ann.able' }] }), { messaging: [{ app: 'messenger', handle: 'ann.able' }] });
  assert.deepEqual(personFields({ messaging: [] }), { messaging: undefined }, 'an empty list clears them'); assert.deepEqual(personFields({ firstName: 'A' }), { firstName: 'A' }, 'left alone when not sent');

  // on the record, and in the people details report
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } }, svc = new AccessService(store, host as any, [1]);
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', employeeNo: 'E1', ...personFields({ messaging: [{ app: 'whatsapp', handle: '082 555 0101' }, { app: 'telegram', handle: '@ann' }] }) } as any);
  assert.deepEqual(store.getPerson(T, ann.id)!.messaging, [{ app: 'whatsapp', handle: '082 555 0101' }, { app: 'telegram', handle: '@ann' }]);
  const ctx = { store, reports: new ReportService(store) }, r = runReport(ctx, T, 'masterfile');
  assert.equal((r.rows[0] as any).messaging, 'WhatsApp: 082 555 0101; Telegram: @ann'); assert.ok(r.columns.some(c => c[0] === 'messaging' && c[1] === 'Messaging and social media'));
  assert.ok(!reportTable(store, T, r).columns.includes('Messaging and social media') && !JSON.stringify(reportTable(store, T, r)).includes('@ann'), 'what an AI assistant is given leaves contacts out');
  assert.ok(!readFileSync(new URL('../src/mcp.ts', import.meta.url), 'utf8').includes('messaging'), 'no assistant tool mentions them');

  // import: a column per app; a filled cell replaces that app only
  const csv = 'Employee no,First name,Last name,WhatsApp,Kakao Talk,Telegram,Twitter\nE1,Ann,Able,083 111 2222,ann_kakao,,\nE2,Ben,Botha,,,@ben,@benb\n';
  const res = importPeople(svc, T, csv, { dryRun: false, updateExisting: true }, 'boss');
  assert.deepEqual([res.created, res.updated, res.errors, res.ignoredColumns ?? []], [1, 1, [], []]);
  assert.deepEqual(store.getPerson(T, ann.id)!.messaging, [{ app: 'telegram', handle: '@ann' }, { app: 'whatsapp', handle: '083 111 2222' }, { app: 'kakao', handle: 'ann_kakao' }], 'WhatsApp replaced, KakaoTalk added, Telegram kept');
  assert.deepEqual(store.listPeople(T).find(p => p.firstName === 'Ben')!.messaging, [{ app: 'telegram', handle: '@ben' }, { app: 'x', handle: '@benb' }]);
  assert.equal(importPeople(svc, T, csv, { dryRun: false, updateExisting: true }, 'boss').unchanged, 2, 'the same file again changes nothing');
});
