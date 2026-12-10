import { Store } from './src/store.ts';
import { SyncEngine } from './src/sync/engine.ts';
import { SimulatorDriver } from './src/drivers/simulator.ts';

const T = 'acme';
const front = new SimulatorDriver();
const dock = new SimulatorDriver({ startOffline: true, credentials: ['card'] });
const byDevice: Record<string, SimulatorDriver> = { front, dock };
const host = { async driverFor(d: { id: string }) {
  const s = byDevice[d.id]; if (!s.isConnected()) await s.connect(d as any); return s; } };
const store = new Store();
const engine = new SyncEngine(store, host as any, [1000]);
for (const [id, name] of [['front', 'Front Gate'], ['dock', 'Loading Dock']])
  store.saveDevice({ id, tenantId: T, name, vendor: 'simulator', host: '10.0.0.' + id.length });

store.savePerson({ id: 'p1', tenantId: T, kind: 'employee', firstName: 'Thandi', lastName: 'Nkosi', status: 'active', accessGroupIds: ['staff'] });
store.saveCredential({ id: 'c1', tenantId: T, personId: 'p1', type: 'card', value: '0004521' });
store.saveCredential({ id: 'c2', tenantId: T, personId: 'p1', type: 'fingerprint', value: 'TEMPLATE', format: 'union-fir' });
engine.personChanged(T, 'p1');

console.log('1. Sync (Loading Dock offline):', await engine.runOnce(0), '| pending:', store.pending(T));
dock.online = true;
console.log('2. Dock back online, retry   :', await engine.runOnce(2000), '| pending:', store.pending(T));
console.log('3. Front gate holds fingerprint:', front.users.get('p1')!.templates.length, '| dock:', dock.users.get('p1')!.templates.length);
console.log('4. Warnings:', engine.warnings.map(w => `${w.deviceId}: ${w.message}`));

front.onEvent(e => console.log('   event ->', e.type, e.userId ?? '', e.reason ?? ''));
front.presentCard('0004521'); front.presentCard('9999999');
store.savePerson({ ...store.getPerson(T, 'p1')!, status: 'suspended' });
engine.personChanged(T, 'p1'); await engine.runOnce(0);
console.log('5. After suspending Thandi:'); front.presentCard('0004521');
