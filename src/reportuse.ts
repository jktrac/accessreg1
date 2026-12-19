import type { Store } from './store.ts';

/**
 * Which reports are used: a count for each report and day of how often it was run on screen and downloaded in each format,
 * and for each user their own counts. It feeds the Reports dashboard (the most popular reports) and holds no report content,
 * filters or names of people.
 *
 * Counting starts when this is first used. So that the dashboard is not empty on that day, the downloads of the last 90 days
 * are read once from the audit trail, where every download has always been recorded; reports only run on screen before then
 * were never recorded and cannot be recovered.
 */

const KEEP_DAYS = 90, DAYMS = 86_400_000;
export type UseKind = 'run' | 'pdf' | 'xlsx' | 'csv';
type Counts = { run: number; pdf: number; xlsx: number; csv: number };
interface Use { since: string; seeded?: boolean; days: Record<string, Record<string, Counts>> }
interface Mine { [report: string]: { n: number; last: string } }
const zero = (): Counts => ({ run: 0, pdf: 0, xlsx: 0, csv: 0 }), day = (t: number) => new Date(t).toISOString().slice(0, 10), mineKey = (u: string) => 'reports.use.' + u.toLowerCase();
const total = (c: Counts) => c.run + c.pdf + c.xlsx + c.csv, downloads = (c: Counts) => c.pdf + c.xlsx + c.csv;

export class ReportUseService {
  private store: Store;
  constructor(store: Store) { this.store = store; }

  private mine(tenant: string, user: string): Mine { try { const v = JSON.parse(this.store.getSetting(tenant, mineKey(user)) ?? '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } }
  private load(tenant: string, now: number): Use {
    const raw = this.store.getSetting(tenant, 'reports.use'); if (raw) { try { const v = JSON.parse(raw); if (v && typeof v.days === 'object') return v; } catch { /* start again below */ } }
    // First use: take the downloads of the last 90 days from the audit trail.
    const u: Use = { since: new Date(now).toISOString(), seeded: true, days: {} }, per = new Map<string, Mine>();
    for (const r of this.store.findAudit(tenant, { action: 'report.export', from: new Date(now - KEEP_DAYS * DAYMS).toISOString() }, 20000).rows) {
      let d: any; try { d = typeof r.detail === 'string' ? JSON.parse(r.detail) : r.detail; } catch { continue; } const k: string = d?.report, f: string = d?.format; if (!k || !['pdf', 'xlsx', 'csv'].includes(f)) continue;
      const dd = r.at.slice(0, 10); ((u.days[dd] ??= {})[k] ??= zero())[f as 'pdf'] += 1; if (r.at < u.since) u.since = r.at;
      const m = per.get(r.actor) ?? per.set(r.actor, {}).get(r.actor)!; m[k] = { n: (m[k]?.n ?? 0) + 1, last: !m[k] || r.at > m[k].last ? r.at : m[k].last };
    }
    this.store.setSetting(tenant, 'reports.use', JSON.stringify(u)); for (const [actor, m] of per) if (!this.store.getSetting(tenant, mineKey(actor))) this.store.setSetting(tenant, mineKey(actor), JSON.stringify(m));
    return u;
  }

  /** Counts one use of a report. Never throws: a count is not worth failing a report for. */
  note(tenant: string, user: string, report: string, kind: UseKind, now = Date.now()) {
    try {
      const u = this.load(tenant, now), d = day(now), cut = day(now - KEEP_DAYS * DAYMS); ((u.days[d] ??= {})[report] ??= zero())[kind] += 1;
      for (const k of Object.keys(u.days)) if (k < cut) delete u.days[k];
      this.store.setSetting(tenant, 'reports.use', JSON.stringify(u));
      const m = this.mine(tenant, user); m[report] = { n: (m[report]?.n ?? 0) + 1, last: new Date(now).toISOString() }; this.store.setSetting(tenant, mineKey(user), JSON.stringify(m));
    } catch { /* leave the report alone */ }
  }

  /**
   * The figures of the Reports dashboard, for the reports this user may run (`defs`: key to label and group).
   * Popular is over the last 30 days; never used is over the 90 days that are kept.
   */
  dashboard(tenant: string, user: string, defs: Record<string, { label: string; group: string }>, now = Date.now()) {
    const u = this.load(tenant, now), from30 = day(now - 29 * DAYMS), from90 = day(now - KEEP_DAYS * DAYMS), sum = new Map<string, Counts>(), ever = new Set<string>();
    for (const [d, per] of Object.entries(u.days)) for (const [k, c] of Object.entries(per)) { if (!defs[k] || d < from90) continue; ever.add(k); if (d < from30) continue; const s = sum.get(k) ?? sum.set(k, zero()).get(k)!; for (const f of ['run', 'pdf', 'xlsx', 'csv'] as const) s[f] += c[f]; }
    const row = (k: string, c: Counts) => ({ report: k, name: defs[k].label, group: defs[k].group, n: total(c), runs: c.run, downloads: downloads(c) });
    const popular = [...sum].map(([k, c]) => row(k, c)).filter(r => r.n > 0).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
    const all = popular.reduce((t, r) => ({ runs: t.runs + r.runs, downloads: t.downloads + r.downloads }), { runs: 0, downloads: 0 }), fmt = [...sum.values()].reduce((t, c) => ({ pdf: t.pdf + c.pdf, xlsx: t.xlsx + c.xlsx, csv: t.csv + c.csv }), { pdf: 0, xlsx: 0, csv: 0 });
    const days = [...Array(14)].map((_, i) => { const d = day(now - (13 - i) * DAYMS), per = u.days[d] ?? {}; let runs = 0, dl = 0; for (const [k, c] of Object.entries(per)) if (defs[k]) { runs += c.run; dl += downloads(c); } return { date: d, runs, downloads: dl }; });
    const groups = new Map<string, number>(); for (const r of popular) groups.set(r.group, (groups.get(r.group) ?? 0) + r.n);
    const mine = Object.entries(this.mine(tenant, user)).filter(([k]) => defs[k]).map(([k, v]) => ({ report: k, name: defs[k].label, n: v.n, last: v.last }));
    const unused = Object.keys(defs).filter(k => !ever.has(k)).map(k => ({ report: k, name: defs[k].label, group: defs[k].group })).sort((a, b) => a.name.localeCompare(b.name));
    return { at: new Date(now).toISOString(), since: u.since, seeded: !!u.seeded, reports: Object.keys(defs).length, runs: all.runs, downloads: all.downloads, popular: popular.slice(0, 8), used: popular.length, days, formats: fmt,
      groups: [...groups].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n), mine: mine.slice().sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)).slice(0, 5), recent: mine.slice().sort((a, b) => a.last < b.last ? 1 : -1).slice(0, 5), unused };
  }
}
