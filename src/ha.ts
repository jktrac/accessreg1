// Redundancy: an active copy and one or more standbys of the same server, on PostgreSQL.
//
// With ACCESSCTL_HA=1 every copy asks PostgreSQL for one lock when it starts. The copy that gets it is the active one:
// it starts the application and does all the work. Every other copy is a standby: it starts nothing, keeps no state,
// answers the load balancer's readiness check with "not ready", and asks for the lock again every few seconds. The
// lock belongs to the active copy's database connection, so when that copy stops, crashes or loses its network, the
// database frees the lock and a standby takes it, starts the application from the database, and becomes the active one.
//
// Only one copy ever works at a time. That is deliberate: the application keeps people, settings and the state of
// each terminal in memory, and holds the terminals' connections, so two working copies would disagree. One working
// copy with a standby gives the redundancy without that risk.
//
//   /healthz   200 from any copy that is running (use it to restart a copy that hangs)
//   /readyz    200 only from the active copy (use it for the load balancer, so traffic and terminals go there)

import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { PgDb } from './pg.ts';

export interface HaNode { name: string; role: 'active' | 'standby'; seenAt: string; since: string; version: string; fresh: boolean }
export interface Ha { name: string; nodes(now?: number): HaNode[]; release(): void }
const EVERY = 3000, STALE = 20_000;

/** A number for the lock, the same for every copy of one installation and different for another schema of the same database. */
function lockKey(schema: string | undefined): number { let h = 7; for (const c of 'tracregisterone:' + (schema ?? 'public')) h = (h * 31 + c.charCodeAt(0)) % 2_000_000_011; return h; }

/**
 * Waits until this copy is the active one, answering health checks as a standby meanwhile, then returns.
 * Afterwards it keeps checking that the lock is still ours; if it is ever lost, the process ends so that whatever
 * runs it (systemd, a container service) starts it again as a standby. A copy never keeps working without the lock.
 */
export async function lead(url: string, port: number, version: string, log: (s: string) => void = console.log): Promise<Ha> {
  const name = process.env.ACCESSCTL_NODE_NAME || `${hostname()}:${port}`, db = new PgDb(url), key = lockKey(db.config.schema), started = Date.now();
  const q = (sql: string, params: unknown[] = []) => db.call({ kind: 'query', sql, params }).rows;
  db.call({ kind: 'script', sql: 'create table if not exists ha_node(name text primary key, role text not null, seen bigint not null, since bigint not null, version text not null)' });
  const tryLock = () => { const ok = q('select pg_try_advisory_lock($1::bigint) as ok', [key])[0]?.ok; return ok === true || ok === 1 || ok === 't'; };   // the connection hands a boolean back as 1
  const beat = (role: string, since: number) => { q('insert into ha_node(name, role, seen, since, version) values ($1,$2,$3,$4,$5) on conflict (name) do update set role=excluded.role, seen=excluded.seen, since=excluded.since, version=excluded.version', [name, role, Date.now(), since, version]); };

  if (!tryLock()) {
    // a standby: say so to the load balancer, and wait
    const standby = createServer((req, res) => {
      const alive = req.url === '/healthz';
      res.writeHead(alive ? 200 : 503, { 'content-type': 'application/json', 'retry-after': '5', 'cache-control': 'no-store' });
      res.end(JSON.stringify(alive ? { ok: true, role: 'standby', node: name } : { error: 'This copy is a standby. The active copy answers at the same address.', role: 'standby' }));
    });
    await new Promise<void>((ok, bad) => { standby.once('error', bad); standby.listen(port, ok); });
    log(`standby: ${name} is waiting; another copy is active. /readyz answers 503 until this copy takes over.`);
    for (;;) {
      let got = false; try { beat('standby', started); got = tryLock(); } catch (e: any) { log('standby: database not reachable, trying again: ' + String(e?.message ?? e)); }
      if (got) break; await new Promise(r => setTimeout(r, EVERY));
    }
    await new Promise<void>(ok => { standby.close(() => ok()); standby.closeAllConnections(); });
    log(`standby: ${name} has taken over and is starting as the active copy.`);
  }
  const since = Date.now(); beat('active', since); log(`active: ${name} holds the lock and does the work.`);
  let misses = 0;
  const watch = setInterval(() => {
    try { if (!tryLock()) throw new Error('another copy holds the lock'); beat('active', since); misses = 0; }
    catch (e: any) { if (++misses >= 3 || /another copy/.test(String(e?.message))) { console.error(`active: ${name} no longer holds the lock (${String(e?.message ?? e)}). Stopping, so that only one copy works.`); process.exit(1); } }
  }, EVERY);
  watch.unref();
  return { name,
    nodes: (now = Date.now()) => q('select name, role, seen, since, version from ha_node order by name').map((r: any) => ({ name: r.name, role: r.role, seenAt: new Date(Number(r.seen)).toISOString(), since: new Date(Number(r.since)).toISOString(), version: r.version, fresh: now - Number(r.seen) < STALE })),
    release: () => { clearInterval(watch); try { q('delete from ha_node where name=$1', [name]); q('select pg_advisory_unlock_all()'); } catch { /* the connection closing frees it too */ } db.close(); } };
}
