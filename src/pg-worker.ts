// Runs the PostgreSQL connection on its own thread, so the rest of the program can ask it a question and wait for the answer in place.
import { workerData, type MessagePort } from 'node:worker_threads';
import { PgConn, type PgConfig } from './pg-wire.ts';

const { port, flag, config } = workerData as { port: MessagePort; flag: Int32Array; config: PgConfig };
let conn: PgConn | undefined, inTx = false;
async function run(m: { kind: 'query' | 'script' | 'info'; sql: string; params?: unknown[] }) {
  if (!conn?.alive) { if (inTx) { inTx = false; throw new Error('The connection to PostgreSQL was lost in the middle of a change. The change was not saved.'); } conn = new PgConn(config); await conn.connect(); }
  if (m.kind === 'info') return { rows: [{ encrypted: conn.encrypted ? 1 : 0, version: conn.serverVersion }], count: 0 };
  const r = m.kind === 'script' ? await conn.script(m.sql) : await conn.query(m.sql, m.params);
  if (m.kind === 'script') { const s = m.sql.trim().toLowerCase(); if (s === 'begin') inTx = true; else if (s === 'commit' || s === 'rollback') inTx = false; }
  return r;
}
port.on('message', async m => {
  let out: unknown; try { out = { ok: await run(m) }; } catch (e: any) { out = { error: String(e?.message ?? e), code: e?.code }; }
  port.postMessage(out); Atomics.store(flag, 0, 1); Atomics.notify(flag, 0);
});
