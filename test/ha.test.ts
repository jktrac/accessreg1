import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { LicenceService } from '../src/licence.ts';
import { PlatformOps } from '../src/platformops.ts';

// Two real copies of the server against a real PostgreSQL. Runs where ACCESSCTL_TEST_PG is set (the postgres job in CI).
const PG = process.env.ACCESSCTL_TEST_PG;
const freePort = () => new Promise<number>(ok => { const s = createServer(); s.listen(0, () => { const p = (s.address() as any).port; s.close(() => ok(p)); }); });
const code = async (port: number, path: string, init?: RequestInit) => { try { return (await fetch(`http://127.0.0.1:${port}${path}`, init)).status; } catch { return 0; } };
const until = async (what: () => Promise<boolean>, ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { if (await what()) return true; await new Promise(r => setTimeout(r, 200)); } return false; };

test('redundancy: one copy works, the standby refuses traffic, and takes over when the active copy dies', { skip: !PG, timeout: 120_000 }, async t => {
  const schema = 'ha_' + Date.now().toString(36), url = `${PG}${PG!.includes('?') ? '&' : '?'}schema=${schema}`, [pa, pb, va, vb] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const procs: ChildProcess[] = []; t.after(() => { for (const p of procs) p.kill('SIGKILL'); });
  const start = (name: string, port: number, virdi: number) => { const p = spawn(process.execPath, ['--no-warnings', 'src/main.ts'], { env: { ...process.env, PORT: String(port), ACCESSCTL_DATABASE_URL: url, ACCESSCTL_DB: '', ACCESSCTL_HA: '1', ACCESSCTL_NODE_NAME: name, ACCESSCTL_SECRET_KEY: 'a-test-secret-key-0123456789', ACCESSCTL_TOKENS: 'tok:acme', ACCESSCTL_VIRDI_PORT: String(virdi), ACCESSCTL_DEMO: '' }, stdio: 'ignore' }); procs.push(p); return p; };
  const auth = { authorization: 'Bearer tok', 'content-type': 'application/json' };

  const a = start('copy-a', pa, va);
  assert.ok(await until(async () => await code(pa, '/readyz') === 200, 40_000), 'the first copy becomes the active one');
  start('copy-b', pb, vb);
  assert.ok(await until(async () => await code(pb, '/healthz') === 200, 30_000), 'the second copy is running');
  assert.equal(await code(pb, '/readyz'), 503, 'a standby is not ready, so the load balancer sends it nothing');
  assert.equal(await code(pb, '/api/people', { headers: auth }), 503, 'a standby does no work');
  assert.equal(await code(pa, '/api/people', { method: 'POST', headers: auth, body: JSON.stringify({ firstName: 'Fail', lastName: 'Over' }) }), 201);

  a.kill('SIGKILL');                                                    // the active copy dies without warning
  assert.ok(await until(async () => await code(pb, '/readyz') === 200, 40_000), 'the standby takes over');
  const people = await (await fetch(`http://127.0.0.1:${pb}/api/people`, { headers: auth })).json() as any[];
  assert.equal(people.length, 1); assert.equal(people[0].lastName, 'Over');                       // from the database: nothing was lost

  start('copy-a', pa, va);                                              // the first copy comes back: it is the standby now
  assert.ok(await until(async () => await code(pa, '/healthz') === 200, 30_000));
  assert.equal(await code(pa, '/readyz'), 503); assert.equal(await code(pb, '/readyz'), 200);
});

test('ACCESSCTL_HA=1 without PostgreSQL is refused at start', { timeout: 30_000 }, async () => {
  const p = spawn(process.execPath, ['--no-warnings', 'src/main.ts'], { env: { ...process.env, PORT: String(await freePort()), ACCESSCTL_HA: '1', ACCESSCTL_DATABASE_URL: '', ACCESSCTL_DB: '', ACCESSCTL_DEMO: '1' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; p.stderr!.on('data', d => { err += d; }); const exit = await new Promise<number | null>(ok => p.on('exit', ok));
  assert.equal(exit, 1); assert.match(err, /needs PostgreSQL/);
});

test('health: says when no standby is running, when one is, and when it runs another version', async () => {
  const store = new Store(), svc = new AccessService(store, { async driverFor() { throw new Error('none'); } } as any, [1]), lic = new LicenceService(store, 'supplier');
  let nodes: any[] = [{ name: 'a', role: 'active', version: '1.0.0', fresh: true, seenAt: '', since: '' }];
  const ops = new PlatformOps(store, svc, lic, 'supplier', { version: '1.0.0', startedAt: Date.now(), database: 'PostgreSQL', force2fa: true, https: true, demo: false, ha: { name: 'a', nodes: () => nodes, release() {} } });
  const whats = async () => (await ops.health()).checks.map(c => c.what);
  assert.ok((await whats()).includes('No standby copy is running'));
  nodes = [...nodes, { name: 'b', role: 'standby', version: '1.0.0', fresh: true, seenAt: '', since: '' }];
  let w = await whats(); assert.ok(!w.includes('No standby copy is running')); assert.equal((await ops.health()).server.redundancy.copies!.length, 2);
  nodes[1] = { ...nodes[1], version: '0.9.0' }; assert.ok((await whats()).includes('A standby runs another version'));
  nodes[1] = { ...nodes[1], fresh: false }; assert.ok((await whats()).includes('No standby copy is running'));       // a standby not heard from is no standby
  const solo = new PlatformOps(store, svc, lic, 'supplier', { version: '1.0.0', startedAt: Date.now(), database: 'PostgreSQL', force2fa: true, https: true, demo: false });
  w = (await solo.health()).checks.map(c => c.what); assert.ok(w.includes('No redundancy'));
});
