// The report writer: a customer's own reports.
//
// A custom report is one of the standard reports with choices laid over it: which columns, which rows (conditions),
// grouped or not, sorted how, and the period it covers. Because the standard report still produces the rows, a custom
// report can never show a user more than the standard report would: the same licence checks, the same user types and
// the same limit to a user's own region apply.
//
// A report belongs to whoever made it. It is theirs alone, or shared with everyone, with user types or with named
// users. An administrator can make one a standard report: it is then listed with the standard reports for everyone
// who may run its base report.
//
// A report can be drafted from a description in plain words. The built-in reader recognises the subject, the period,
// departments, grouping, limits and sorting, and asks when the subject or the period is not clear. With AI answers on,
// the AI service drafts the same definition; the definition it sends back is checked like one made by hand.

import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';
import { REPORT_DEFS, reportColumns, runReport, siteOffset, type ReportContext, type ReportParams, type ReportResult } from './reports.ts';
import { PERIODS, periodRange } from './schedules.ts';

export type Op = 'is' | 'isnot' | 'contains' | 'notcontains' | 'gt' | 'lt' | 'atleast' | 'atmost' | 'empty' | 'notempty';
export const OPS: Record<Op, string> = { is: 'is', isnot: 'is not', contains: 'contains', notcontains: 'does not contain', gt: 'is more than (or after)', lt: 'is less than (or before)', atleast: 'is at least', atmost: 'is at most', empty: 'is empty', notempty: 'is not empty' };
export type Fn = 'sum' | 'avg' | 'min' | 'max';
export const FNS: Record<Fn, string> = { sum: 'Total', avg: 'Average', min: 'Lowest', max: 'Highest' };
export interface Cond { col: string; op: Op; value?: string }
export interface Share { all?: boolean; types?: string[]; users?: string[] }
export interface CustomReport {
  id: string; name: string; about?: string; base: string;
  /** For a base report over a period: one of PERIODS, or 'ask' to choose the dates each time it is run. */ period?: string;
  /** For a base report that counts days (expiry, inactivity). */ days?: number;
  params: Pick<ReportParams, 'personKind' | 'department' | 'company' | 'branch' | 'type' | 'itemStatus' | 'itemType'>;
  /** Column keys in the order shown. Not used when the report is grouped. */ columns: string[];
  where: Cond[];
  group?: { by: string; totals: { col: string; fn: Fn }[] };
  /** Conditions on the grouped rows (on `count` and on the totals). */ having: Cond[];
  sort: { col: string; dir: 'asc' | 'desc' }[];
  /** Keep only the first so many rows, after sorting. */ top?: number;
  owner: string; share: Share; standard?: boolean;
  createdAt: string; updatedAt: string; updatedBy: string;
}
export interface Viewer { username: string; /** The user's type and, where they have one, their own user type (custom role). */ types: string[]; isAdmin: boolean }
export interface Question { id: string; text: string; options?: { value: string; label: string }[] }
export interface DraftReply { by: 'built-in' | 'ai'; question?: Question; report?: Omit<CustomReport, 'id' | 'owner' | 'createdAt' | 'updatedAt' | 'updatedBy'>; notes: string[]; notice?: string; reply?: string }

const KEY = 'reports.custom', MAX = 500;
const clean = (v: unknown, n: number) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const totalKey = (t: { col: string; fn: Fn }) => `${t.fn}_${t.col}`;
/** Time shown as hours and minutes ("1:25") counts as minutes, so it can be compared, added up and sorted. */
const HM = /^(-?)(\d+):([0-5]\d)$/;
const num = (v: unknown) => { if (typeof v === 'number') return v; if (typeof v !== 'string' || v.trim() === '') return undefined; const m = HM.exec(v.trim()); return m ? (m[1] ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : Number.isFinite(Number(v)) ? Number(v) : undefined; };
const isHm = (v: unknown) => typeof v === 'string' && HM.test(v.trim());
const hm = (min: number) => `${min < 0 ? '-' : ''}${Math.floor(Math.abs(Math.round(min)) / 60)}:${String(Math.abs(Math.round(min)) % 60).padStart(2, '0')}`;
/** How a condition reads under the report's title. */
const SAY: Record<Op, string> = { is: 'is', isnot: 'is not', contains: 'contains', notcontains: 'does not contain', gt: 'more than', lt: 'less than', atleast: 'at least', atmost: 'at most', empty: 'is empty', notempty: 'is not empty' };
const text = (v: unknown) => v === undefined || v === null || v === false ? '' : v === true ? 'yes' : String(v);

/** Whether a row passes a condition. Numbers compare as numbers, everything else as text without regard to capitals. */
export function passes(row: any, c: Cond): boolean {
  const v = row[c.col], a = text(v).trim().toLowerCase(), b = (c.value ?? '').trim().toLowerCase();
  if (c.op === 'empty') return a === ''; if (c.op === 'notempty') return a !== '';
  if (c.op === 'contains') return a.includes(b); if (c.op === 'notcontains') return !a.includes(b);
  // a plain number against time shown as hours and minutes: hours for a column of hours, minutes otherwise ("more than 9" worked hours, "more than 15" minutes late)
  const x = num(v), y0 = num(c.value), y = y0 !== undefined && isHm(v) && !isHm(c.value) && /hours/i.test(c.col) ? y0 * 60 : y0, both = x !== undefined && y !== undefined;
  if (c.op === 'is') return both ? x === y : a === b; if (c.op === 'isnot') return both ? x !== y : a !== b;
  if (a === '') return false;                                            // nothing there is neither more nor less
  const cmp = both ? x - y : a < b ? -1 : a > b ? 1 : 0;
  return c.op === 'gt' ? cmp > 0 : c.op === 'lt' ? cmp < 0 : c.op === 'atleast' ? cmp >= 0 : cmp <= 0;
}

/** What the grouped form of a report shows: the column it is grouped by, how many rows, and each total. */
export function groupColumns(base: string, g: NonNullable<CustomReport['group']>, label: Record<string, string> = Object.fromEntries(reportColumns(base))): (readonly [string, string])[] {
  return [[g.by, label[g.by] ?? g.by], ['count', 'Rows'], ...g.totals.map(t => [totalKey(t), `${FNS[t.fn]} ${String(label[t.col] ?? t.col).replace(/^./, c => c.toLowerCase())}`] as const)];
}

export class ReportWriter {
  private store: Store;
  /** Drafts a report with the AI service, when one is in use. Set by whoever has the assistant. */ ai?: { live: (tenant: string) => boolean; call: (tenant: string, system: string, turns: { role: 'user' | 'assistant'; content: string }[]) => Promise<string> };
  constructor(store: Store) { this.store = store; }

  private all(tenant: string): CustomReport[] { try { const v = JSON.parse(this.store.getSetting(tenant, KEY) ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; } }
  private keep(tenant: string, list: CustomReport[]) { this.store.setSetting(tenant, KEY, JSON.stringify(list)); }

  private shared(r: CustomReport) { return !!r.standard || !!r.share.all || !!r.share.types?.length || !!r.share.users?.length; }
  /** Whether this user may see and run the report at all (before the check on its base report). An administrator sees every report that is shared with anyone, to look after them; never a private one. */
  private sees(r: CustomReport, v: Viewer) { return r.owner === v.username || !!r.standard || !!r.share.all || v.types.some(t => !!r.share.types?.includes(t)) || !!r.share.users?.includes(v.username) || (v.isAdmin && this.shared(r)); }
  /** The owner changes their own report. An administrator changes any report that is shared or standard, never someone's private one. */
  private edits(r: CustomReport, v: Viewer) { return r.owner === v.username || (v.isAdmin && this.shared(r)); }

  /** The reports this user may run, own reports first. `allowed` is the base reports the user may run. */
  list(tenant: string, v: Viewer, allowed: Record<string, unknown>) {
    return this.all(tenant).filter(r => this.sees(r, v) && allowed[r.base]).map(r => ({ ...r, mine: r.owner === v.username, canEdit: this.edits(r, v), baseLabel: REPORT_DEFS[r.base]?.label ?? r.base }))
      .sort((a, b) => Number(b.mine) - Number(a.mine) || a.name.localeCompare(b.name));
  }
  get(tenant: string, id: string, v: Viewer, allowed: Record<string, unknown>): CustomReport {
    const r = this.all(tenant).find(x => x.id === id); if (!r || !this.sees(r, v) || !allowed[r.base]) throw new HttpError(404, 'That report does not exist, or is not shared with you.');
    return r;
  }

  /** What a report can be built from: each base report the user may run, with its columns. */
  catalogue(allowed: Record<string, unknown>) {
    return Object.keys(allowed).filter(k => REPORT_DEFS[k]).map(k => ({ key: k, label: REPORT_DEFS[k].label, group: REPORT_DEFS[k].group, needs: REPORT_DEFS[k].needs, filters: REPORT_DEFS[k].filters.filter(f => ['personKind', 'department', 'company', 'branch', 'itemStatus', 'itemType'].includes(f)), columns: reportColumns(k) }));
  }

  /** Checks a definition and puts it in its stored form. Every problem is said in words the user can act on. */
  check(input: any, allowed: Record<string, unknown>): Omit<CustomReport, 'id' | 'owner' | 'createdAt' | 'updatedAt' | 'updatedBy'> {
    const name = clean(input?.name, 80); if (!name) throw new HttpError(400, 'Give the report a name.');
    const base = String(input?.base ?? ''), def = REPORT_DEFS[base]; if (!def) throw new HttpError(400, 'Choose what the report is based on.');
    if (!allowed[base]) throw new HttpError(403, `You may not run "${def.label}", so a report cannot be built on it.`);
    const cols = reportColumns(base), has = new Set(cols.map(c => c[0])), label = Object.fromEntries(cols);
    let period: string | undefined, days: number | undefined;
    if (def.needs === 'period') { period = String(input?.period ?? 'last7'); if (period !== 'ask' && !PERIODS[period]) throw new HttpError(400, 'Choose the period the report covers.'); }
    if (def.needs === 'days') { days = Math.round(Number(input?.days ?? 30)); if (!(days >= 1 && days <= 3650)) throw new HttpError(400, 'The number of days must be between 1 and 3650.'); }
    const params: CustomReport['params'] = {};
    for (const k of ['personKind', 'department', 'company', 'branch', 'itemStatus', 'itemType'] as const) { const v = clean(input?.params?.[k], 100); if (v && def.filters.includes(k)) params[k] = v; }
    if (params.personKind && !['employee', 'contractor', 'visitor'].includes(params.personKind)) throw new HttpError(400, 'The type of person must be employee, contractor or visitor.');
    const conds = (list: unknown, ok: Set<string>, what: string): Cond[] => (Array.isArray(list) ? list : []).slice(0, 12).map((c: any) => {
      const col = String(c?.col ?? ''), op = String(c?.op ?? '') as Op; if (!ok.has(col)) throw new HttpError(400, `A ${what} names a column this report does not have: "${col}".`);
      if (!OPS[op]) throw new HttpError(400, `A ${what} has a comparison that is not known: "${op}".`);
      const value = clean(c?.value, 120); if (!['empty', 'notempty'].includes(op) && value === '') throw new HttpError(400, `Give the value for the ${what} on "${label[col] ?? col}".`);
      return ['empty', 'notempty'].includes(op) ? { col, op } : { col, op, value };
    });
    const where = conds(input?.where, has, 'condition');
    let group: CustomReport['group'], out = has;
    if (input?.group && input.group.by) {
      const by = String(input.group.by); if (!has.has(by)) throw new HttpError(400, `The report cannot be grouped by "${by}": it has no such column.`);
      const totals = (Array.isArray(input.group.totals) ? input.group.totals : []).slice(0, 8).map((t: any) => { const col = String(t?.col ?? ''), fn = String(t?.fn ?? 'sum') as Fn; if (!has.has(col)) throw new HttpError(400, `A total names a column this report does not have: "${col}".`); if (!FNS[fn]) throw new HttpError(400, `A total has a calculation that is not known: "${fn}".`); return { col, fn }; });
      group = { by, totals: totals.filter((t: any, i: number) => totals.findIndex((x: any) => totalKey(x) === totalKey(t)) === i) }; out = new Set(groupColumns(base, group).map(c => c[0]));
    }
    const having = group ? conds(input?.having, out, 'condition on the groups') : [];
    let columns = (Array.isArray(input?.columns) ? input.columns.map(String) : []).filter((c: string, i: number, a: string[]) => has.has(c) && a.indexOf(c) === i);
    if (!columns.length) columns = cols.map(c => c[0]);
    const sort = (Array.isArray(input?.sort) ? input.sort : []).slice(0, 3).map((x: any) => ({ col: String(x?.col ?? ''), dir: x?.dir === 'desc' ? 'desc' as const : 'asc' as const })).filter((x: any) => (group ? out : has).has(x.col));
    const top = input?.top === undefined || input?.top === null || input?.top === '' ? undefined : Math.round(Number(input.top)); if (top !== undefined && !(top >= 1 && top <= 10000)) throw new HttpError(400, 'The number of rows to keep must be between 1 and 10000.');
    const sh = input?.share ?? {}, share: Share = sh.all === true ? { all: true } : { ...(Array.isArray(sh.types) && sh.types.length ? { types: [...new Set<string>(sh.types.map((x: any) => clean(x, 60)).filter(Boolean))].slice(0, 40) } : {}), ...(Array.isArray(sh.users) && sh.users.length ? { users: [...new Set<string>(sh.users.map((x: any) => clean(x, 80)).filter(Boolean))].slice(0, 200) } : {}) };
    const about = clean(input?.about, 300);
    return { name, ...(about ? { about } : {}), base, ...(period ? { period } : {}), ...(days ? { days } : {}), params, columns, where, ...(group ? { group } : {}), having, sort, ...(top ? { top } : {}), share, ...(input?.standard === true ? { standard: true } : {}) };
  }

  /** Saves a new report, or a change to one. Only an administrator makes a report standard, or takes that away. */
  save(tenant: string, input: any, v: Viewer, allowed: Record<string, unknown>): CustomReport {
    const list = this.all(tenant), now = new Date().toISOString(), old = input?.id ? list.find(r => r.id === input.id) : undefined;
    if (input?.id && (!old || !this.sees(old, v))) throw new HttpError(404, 'That report does not exist, or is not shared with you.');
    if (old && !this.edits(old, v)) throw new HttpError(403, 'Only the person who made this report, or an administrator, can change it. Use "Copy" to make one of your own.');
    const d = this.check(input, allowed);
    if (!!d.standard !== !!old?.standard && !v.isAdmin) throw new HttpError(403, 'Only an administrator can make a report a standard report, or take that away.');
    if (list.some(r => r.id !== old?.id && r.owner === (old?.owner ?? v.username) && r.name.toLowerCase() === d.name.toLowerCase())) throw new HttpError(409, `You already have a report called "${d.name}". Give this one another name.`);
    if (!old && list.length >= MAX) throw new HttpError(409, `There are already ${MAX} custom reports. Remove one that is no longer used first.`);
    const r: CustomReport = { ...d, id: old?.id ?? randomUUID(), owner: old?.owner ?? v.username, createdAt: old?.createdAt ?? now, updatedAt: now, updatedBy: v.username };
    this.keep(tenant, old ? list.map(x => x.id === r.id ? r : x) : [...list, r]);
    this.store.audit(tenant, v.username, old ? 'report.custom.change' : 'report.custom.create', { id: r.id, name: r.name, base: r.base, shared: r.share.all ? 'everyone' : [...(r.share.types ?? []).map(t => 'type ' + t), ...(r.share.users ?? [])].join(', ') || 'nobody', standard: !!r.standard });
    return r;
  }
  remove(tenant: string, id: string, v: Viewer) {
    const list = this.all(tenant), r = list.find(x => x.id === id); if (!r || !this.sees(r, v)) throw new HttpError(404, 'That report does not exist, or is not shared with you.');
    if (!this.edits(r, v)) throw new HttpError(403, 'Only the person who made this report, or an administrator, can remove it.');
    this.keep(tenant, list.filter(x => x.id !== id)); this.store.audit(tenant, v.username, 'report.custom.remove', { id, name: r.name });
    return { ok: true };
  }

  /**
   * Runs a definition: the base report first, then the conditions, the grouping, the sorting and the choice of columns.
   * `over` is the period chosen at run time, for a report that asks each time.
   */
  run(ctx: ReportContext, tenant: string, d: Pick<CustomReport, 'name' | 'base' | 'period' | 'days' | 'params' | 'columns' | 'where' | 'group' | 'having' | 'sort' | 'top'>, over: { from?: string; to?: string } = {}, now = Date.now(), limit?: { deviceIds: Set<string>; personIds: Set<string> }): ReportResult {
    const def = REPORT_DEFS[d.base]; if (!def) throw new HttpError(404, 'unknown report');
    const p: ReportParams = { ...d.params };
    if (def.needs === 'period') { if (d.period && d.period !== 'ask') Object.assign(p, periodRange(d.period, now, siteOffset(ctx.store, tenant))); else Object.assign(p, over.from && over.to ? { from: over.from, to: over.to } : periodRange('last7', now, siteOffset(ctx.store, tenant))); }
    if (def.needs === 'days') p.days = d.days ?? 30;
    const r = runReport(ctx, tenant, d.base, p, now, limit), label = Object.fromEntries(r.columns), filters = [...r.filters];
    let rows = r.rows as any[], columns: (readonly [string, string])[];
    for (const c of d.where) { rows = rows.filter(row => passes(row, c)); filters.push(`${label[c.col] ?? c.col} ${SAY[c.op]}${c.value !== undefined ? ' ' + c.value : ''}`); }
    if (d.group) {
      const g = d.group, by = new Map<string, any[]>(); for (const row of rows) { const k = text(row[g.by]).trim() || '(none)'; if (!by.has(k)) by.set(k, []); by.get(k)!.push(row); }
      const heads = groupColumns(d.base, g, label);                     // with the headings the base report gave, which carry the unit time is shown in
      rows = [...by.entries()].map(([k, list]) => { const out: any = { [g.by]: k, count: list.length };
        for (const t of g.totals) { const vals = list.map(x => num(x[t.col])).filter((x): x is number => x !== undefined), asTime = list.some(x => isHm(x[t.col]));
          const v = !vals.length ? 0 : t.fn === 'sum' ? vals.reduce((a, b) => a + b, 0) : t.fn === 'avg' ? vals.reduce((a, b) => a + b, 0) / vals.length : t.fn === 'min' ? Math.min(...vals) : Math.max(...vals);
          out[totalKey(t)] = asTime ? hm(v) : Math.round(v * 100) / 100; }                 // time that came as hours and minutes goes back out the same way
        return out; });
      columns = heads; filters.push(`Grouped by ${String(label[g.by] ?? g.by).replace(/^./, c => c.toLowerCase())}`);
      const hl = Object.fromEntries(heads); for (const c of d.having) { rows = rows.filter(row => passes(row, c)); filters.push(`${hl[c.col] ?? c.col} ${SAY[c.op]}${c.value !== undefined ? ' ' + c.value : ''}`); }
    } else columns = d.columns.map(k => [k, label[k] ?? k] as const).filter(([k]) => label[k] !== undefined);
    if (!d.group && !columns.length) columns = r.columns;
    if (d.sort.length) { const hl = Object.fromEntries(columns);
      rows = [...rows].sort((a, b) => { for (const s of d.sort) { const x = num(a[s.col]), y = num(b[s.col]); const c = x !== undefined && y !== undefined ? x - y : text(a[s.col]).localeCompare(text(b[s.col]), undefined, { sensitivity: 'base', numeric: true }); if (c) return s.dir === 'desc' ? -c : c; } return 0; });
      filters.push('Sorted by ' + d.sort.map(s => `${String(hl[s.col] ?? label[s.col] ?? s.col).replace(/^./, c => c.toLowerCase())}${s.dir === 'desc' ? ', highest first' : ''}`).join(', then '));
    }
    if (d.top && rows.length > d.top) { rows = rows.slice(0, d.top); filters.push(`First ${d.top} rows`); }
    return { key: d.base, label: d.name, rows, columns, truncated: r.truncated, from: r.from, to: r.to, filters, custom: true };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // From a description in plain words

  /**
   * Drafts a report from what the user typed. `turns` is the conversation so far, oldest first (the user's messages and
   * the questions asked); `fixed` is what the user chose from a question's options. `names` are the departments,
   * branches and companies on file, used here to recognise them and never sent to an AI service.
   */
  async draft(tenant: string, input: any, allowed: Record<string, unknown>, names: { departments: string[]; branches: string[]; companies: string[]; types: { id: string; label: string }[] }, actor: string): Promise<DraftReply> {
    const turns: { role: 'user' | 'assistant'; content: string }[] = (Array.isArray(input?.turns) ? input.turns : []).filter((t: any) => (t?.role === 'user' || t?.role === 'assistant') && typeof t.content === 'string').slice(-10).map((t: any) => ({ role: t.role, content: clean(t.content, 1000) }));
    const said = turns.filter(t => t.role === 'user').map(t => t.content).join('. '); if (!said.trim()) throw new HttpError(400, 'Describe the report you want.');
    const fixed = { base: typeof input?.fixed?.base === 'string' ? input.fixed.base : undefined, period: typeof input?.fixed?.period === 'string' ? input.fixed.period : undefined };
    const local = () => this.builtIn(said, fixed, allowed, names);
    if (!this.ai?.live(tenant)) return local();
    try {
      while (turns.length && turns[0].role !== 'user') turns.shift();
      const raw = await this.ai.call(tenant, this.prompt(allowed, names.types), turns), m = /\{[\s\S]*\}/.exec(raw); let j: any; try { j = m ? JSON.parse(m[0]) : undefined; } catch { j = undefined; }
      if (!j || (typeof j.question !== 'string' && typeof j.report !== 'object')) throw new HttpError(502, 'The AI service did not answer in the form asked for');
      this.store.audit(tenant, actor, 'assistant.ai', { chars: said.length, drafted: 'report' });          // that the AI service was used, never what was asked
      if (typeof j.question === 'string' && j.question.trim() && !j.report) return { by: 'ai', notes: [], question: { id: 'ai', text: clean(j.question, 400) } };
      const notes: string[] = [], rep = j.report ?? {}, pr = { ...(rep.params ?? {}) };
      for (const [k, list, word] of [['department', names.departments, 'department'], ['branch', names.branches, 'branch'], ['company', names.companies, 'company']] as const) {   // the AI names them as the user did: match them to what is on file here
        if (!pr[k]) continue; const hit = list.find(n => n.toLowerCase() === String(pr[k]).trim().toLowerCase()) ?? list.find(n => n.toLowerCase().includes(String(pr[k]).trim().toLowerCase()));
        if (hit) pr[k] = hit; else { notes.push(`There is no ${word} called "${clean(pr[k], 60)}", so that was left out.`); delete pr[k]; }
      }
      const report = this.check({ ...rep, params: pr, share: {}, standard: false }, allowed);
      if (typeof j.explanation === 'string' && j.explanation.trim()) notes.unshift(clean(j.explanation, 500));
      return { by: 'ai', notes, report };
    } catch (e) { if (!(e instanceof HttpError)) throw e; return { ...local(), notice: `${e.message.replace(/[.\s]*$/, '')}. This draft was made without the AI service.` }; }
  }

  /** The instructions the AI service is given: the reports, their columns and the form of a definition. No people, no names on file, no figures. */
  prompt(allowed: Record<string, unknown>, types: { id: string; label: string }[]): string {
    const cat = this.catalogue(allowed);
    return [
      'You draft report definitions for the report writer inside TracRegisterOne, a system for access control, visitors and time and attendance. You cannot see any data. You turn what the user asks for into a definition, which the system checks and runs.',
      'Reply with one JSON object and nothing else. Either {"question": string} when something needed is not clear (ask one short question at a time: usually what the report is about, or which period), or {"report": {...}, "explanation": string}.',
      'A report is: {"name": short title, "about": one sentence, "base": a key from BASE REPORTS, "period": one of PERIODS or "ask" (only for a base that needs a period), "days": number (only for a base that needs days), "params": {"personKind": "employee"|"contractor"|"visitor", "department": text, "branch": text, "company": text} (each optional, and only if the base allows that filter; write a department, branch or company as the user wrote it), "columns": [column keys in order] (leave out for all), "where": [{"col": column key, "op": OP, "value": text}], "group": {"by": column key, "totals": [{"col": column key, "fn": "sum"|"avg"|"min"|"max"}]} (optional), "having": [conditions on the grouped rows; "col" is "count" or "<fn>_<column key>"], "sort": [{"col": key, "dir": "asc"|"desc"}], "top": number (optional)}.',
      'Use ONLY the base keys and column keys listed. A grouped report shows the group column, "count" (rows in the group) and the totals; sort and "having" then use those. Do not ask about who may see the report: the user chooses that when saving.',
      'In "explanation", say in one or two plain sentences what the report shows and name anything you had to assume. If no base report can give what is asked, ask a question that says what is possible instead.',
      'OP: ' + Object.entries(OPS).map(([k, v]) => `${k} (${v})`).join('; '),
      'PERIODS: ' + Object.entries(PERIODS).map(([k, v]) => `${k} (${v})`).join('; ') + '; ask (the user chooses the dates each time)',
      'USER TYPES (for information only): ' + types.map(t => t.label).join(', '),
      'BASE REPORTS', ...cat.map(c => `- ${c.key}: ${c.label} [${c.group}; needs ${c.needs}; filters: ${c.filters.join(', ') || 'none'}]. Columns: ${c.columns.map(([k, l]) => `${k} (${l})`).join(', ')}`),
    ].join('\n');
  }

  /** The built-in reader. It never guesses the subject or the period: when either is missing or unclear, it asks. */
  builtIn(said: string, fixed: { base?: string; period?: string }, allowed: Record<string, unknown>, names: { departments: string[]; branches: string[]; companies: string[] }): DraftReply {
    const t = ' ' + said.toLowerCase().replace(/[^a-z0-9&'/ -]+/g, ' ').replace(/\s+/g, ' ') + ' ', notes: string[] = [], hasWord = (w: string) => t.includes(' ' + w + ' ') || t.includes(' ' + w + 's ');
    // 1. what it is about
    let base = fixed.base && allowed[fixed.base] && REPORT_DEFS[fixed.base] ? fixed.base : undefined;
    if (!base) {
      const scores = Object.keys(allowed).filter(k => WORDS[k]).map(k => ({ k, score: WORDS[k].reduce((n, w) => n + (t.includes(' ' + w) ? w.split(' ').length * 2 + (w.length > 6 ? 1 : 0) : 0), 0) })).filter(s => s.score > 0).sort((a, b) => b.score - a.score);
      if (!scores.length) return { by: 'built-in', notes, question: { id: 'base', text: 'What should the report list? Choose the nearest, then I will ask about the rest.', options: COMMON.filter(k => allowed[k]).map(k => ({ value: k, label: REPORT_DEFS[k].label })) } };
      if (scores[1] && scores[1].score >= scores[0].score * 0.6) return { by: 'built-in', notes, question: { id: 'base', text: 'That could be more than one report. Which do you mean?', options: scores.filter(s => s.score >= scores[0].score * 0.6).slice(0, 5).map(s => ({ value: s.k, label: REPORT_DEFS[s.k].label })) } };
      base = scores[0].k;
    }
    const def = REPORT_DEFS[base], cols = reportColumns(base), has = new Set(cols.map(c => c[0])), label = Object.fromEntries(cols);
    // 2. the period
    let period: string | undefined, days: number | undefined; const nDays = /\b(?:last|past|previous|next|within)\s+(\d{1,4})\s+days?\b/.exec(t);
    if (def.needs === 'period') {
      period = fixed.period && (PERIODS[fixed.period] || fixed.period === 'ask') ? fixed.period : PERIOD_WORDS.find(([, words]) => words.some(w => t.includes(' ' + w + ' ')))?.[0];
      if (!period && nDays) { const n = Number(nDays[1]); period = n <= 7 ? 'last7' : 'last30'; if (n !== 7 && n !== 30) notes.push(`A saved report covers the last 7 or the last 30 days, so I used the last ${n <= 7 ? 7 : 30} instead of ${n}.`); }
      if (!period) return { by: 'built-in', notes, question: { id: 'period', text: `Which period should "${def.label}" cover?`, options: [...Object.entries(PERIODS).map(([value, l]) => ({ value, label: l })), { value: 'ask', label: 'Ask me for the dates each time' }] } };
    }
    if (def.needs === 'days') { days = nDays ? Number(nDays[1]) : 30; if (!nDays) notes.push('I used 30 days. Change it if you need another number.'); }
    // 3. who it is about
    const params: any = {};
    if (def.filters.includes('personKind')) { if (hasWord('contractor')) params.personKind = 'contractor'; else if (hasWord('visitor')) params.personKind = 'visitor'; else if (hasWord('employee') || hasWord('staff')) params.personKind = 'employee'; }
    for (const [k, list] of [['department', names.departments], ['branch', names.branches], ['company', names.companies]] as const) {
      if (!def.filters.includes(k)) continue; const hit = [...list].sort((a, b) => b.length - a.length).find(n => n.length > 2 && t.includes(' ' + n.toLowerCase().replace(/[^a-z0-9&'/ -]+/g, ' ') + ' ')); if (hit) params[k] = hit;
    }
    // 4. conditions
    const where: Cond[] = [], having: Cond[] = [];
    if (base === 'transactions' && /\b(refus|denied|deny|reject|not allowed|declin)/.test(t)) where.push({ col: 'event', op: 'contains', value: 'denied' });
    if (base === 'compliance' && has.has('status')) { if (/\bexpired\b/.test(t)) where.push({ col: 'status', op: 'contains', value: 'expired' }); else if (/\b(due|expiring|about to expire|running out)\b/.test(t)) where.push({ col: 'status', op: 'contains', value: 'due' }); }
    // 5. grouping
    let group: CustomReport['group']; const gm = /\b(?:by|per|for each|for every|grouped by|group by)\s+(department|branch|company|person|employee|name|area|door|device|terminal|reader|day|date|shift|type|user|action|screen|make)s?\b/.exec(t);
    if (gm) { const want = GROUP_COL[gm[1]].find(c => has.has(c));
      if (want) group = { by: want, totals: cols.filter(([k]) => MEASURE.test(k)).slice(0, 4).map(([k]) => ({ col: k, fn: 'sum' as Fn })) };
      else notes.push(`"${def.label}" has no ${gm[1]} column, so the report is not grouped. ${def.filters.includes(gm[1]) ? `It can still be narrowed to one ${gm[1]}.` : ''}`.trim()); }
    // 6. limits: "more than 15 minutes", "at least 3 times"
    const main = MAIN[base] && has.has(MAIN[base]) ? MAIN[base] : undefined;
    for (const m of t.matchAll(/\b(more than|over|above|at least|less than|under|below|at most|up to)\s+(\d+(?:\.\d+)?)\s*(minutes?|mins?|hours?|hrs?|times|occasions|days|violations)?/g)) {
      const op: Op = /more|over|above/.test(m[1]) ? 'gt' : m[1] === 'at least' ? 'atleast' : /less|under|below/.test(m[1]) ? 'lt' : 'atmost', unit = m[3] ?? '';
      if (/^(times|occasions|days)/.test(unit) || (!unit && group)) { if (!group && has.has('name')) group = { by: 'name', totals: cols.filter(([k]) => MEASURE.test(k)).slice(0, 4).map(([k]) => ({ col: k, fn: 'sum' as Fn })) }; if (group) having.push({ col: 'count', op, value: m[2] }); }
      else if (main && !/\b(last|past|previous|next|within)\s*$/.test(t.slice(0, m.index))) (group && !/^(min|hour|hr)/.test(unit) ? having : where).push(group && !/^(min|hour|hr)/.test(unit) ? { col: 'sum_' + main, op, value: m[2] } : { col: main, op, value: m[2] });
    }
    // 7. order and how many
    const sort: CustomReport['sort'] = [], topM = /\b(?:top|first|worst|best)\s+(\d{1,4})\b/.exec(t), top = topM ? Number(topM[1]) : undefined;
    const big = group ? (main && group.totals.some(x => x.col === main) ? 'sum_' + main : 'count') : main;
    if (big && (top || /\b(most|highest|worst|longest|biggest|descending)\b/.test(t))) sort.push({ col: big, dir: 'desc' });
    else if (big && /\b(least|lowest|fewest|shortest|ascending)\b/.test(t)) sort.push({ col: big, dir: 'asc' });
    // 8. the name
    const nm = /\b(?:call it|called|named|name it|title)\s+["']?([^"'.]{3,60})/i.exec(said), words: string[] = [def.label];
    if (group) words.push('by ' + String(label[group.by] ?? group.by).toLowerCase()); for (const k of ['department', 'branch', 'company'] as const) if (params[k]) words.push(params[k]);
    if (params.personKind) words.push(params.personKind + 's'); if (period && period !== 'ask') words.push(PERIODS[period].replace(/ \(.*\)| so far/g, '').toLowerCase());
    const name = (nm ? nm[1].trim() : words[0] + (words.length > 1 ? ', ' + words.slice(1).join(', ') : '')).slice(0, 80);
    const report = this.check({ name, base, period, days, params, where, group, having, sort, top }, allowed);
    return { by: 'built-in', notes, report };
  }
}

/** Words that point at each standard report. A longer phrase counts for more. */
const WORDS: Record<string, string[]> = {
  onsite: ['on site', 'onsite', 'who is in', 'who is here', 'currently in', 'inside now', 'on the premises'],
  muster: ['muster', 'evacuation list', 'emergency list'],
  headcount: ['headcount', 'head count', 'how many people in each area', 'people per area', 'count by area'],
  transactions: ['access history', 'transaction', 'swipe', 'movement', 'went through', 'entries and exits', 'door use', 'refused', 'denied', 'access attempts', 'who entered', 'who came in'],
  devices: ['device success', 'success rate', 'terminal performance', 'reader performance', 'failure rate', 'denied per terminal'],
  expiry: ['access expiring', 'access expires', 'access ending', 'expiry of access', 'upcoming expiry'],
  inactivity: ['inactive', 'not used', 'no activity', 'have not swiped', 'not been on site', 'dormant'],
  apb: ['anti-passback violation', 'antipassback violation', 'passback', 'tailgat'],
  apbcount: ['passback by person', 'passback per person', 'most passback', 'repeat passback'],
  apbstatus: ['anti-passback status', 'passback status'],
  alarms: ['alarm', 'door forced', 'door held', 'tamper'],
  compliance: ['certificate', 'medical', 'induction', 'permit', 'licence expir', 'training expir'],
  compliancesummary: ['certificates by department', 'permits by department', 'compliance summary', 'compliance by department'],
  masterfile: ['masterfile', 'master file', 'people details', 'list of people', 'list of employees', 'list of contractors', 'list of visitors', 'list of staff', 'employee list', 'staff list', 'contact details', 'contact list', 'phone list', 'all employees', 'all contractors', 'everyone on file'],
  'tna.timesheet': ['timesheet', 'time sheet', 'daily hours'],
  'tna.hours': ['hours worked', 'total hours', 'hours per person', 'hours per employee', 'normal and overtime hours'],
  'tna.late': ['late', 'latecomer', 'lateness', 'arrived after'],
  'tna.early': ['left early', 'early departure', 'leaving early', 'early leaver', 'went home early', 'clocked out early'],
  'tna.absent': ['absent', 'absence', 'did not come', 'no show', 'awol', 'not at work'],
  'tna.present': ['present', 'attendance', 'who came to work', 'at work'],
  'tna.overtime': ['overtime', 'extra hours', 'sunday hours', 'holiday hours'],
  'tna.firstinlastout': ['first in', 'last out', 'first clock', 'arrival and departure times'],
  'tna.incomplete': ['missing clock', 'forgot to clock', 'incomplete', 'no clock-out', 'no clock out', 'missed clocking'],
  'tna.scheduled': ['scheduled work', 'against the roster', 'against schedule', 'worked their shift', 'planned versus worked'],
  'tna.unscheduled': ['unscheduled', 'worked on a day off', 'rest day work', 'not rostered'],
  'tna.breaks': ['break', 'lunch', 'tea time', 'time away'],
  'admin.audit': ['audit', 'who changed', 'changes made', 'what was changed'],
  'admin.users': ['user account', 'list of users', 'application user', 'system users', 'who can sign in', 'administrators'],
  'admin.rights': ['rights', 'permission', 'user types', 'what each user may do'],
  'admin.activity': ['user activity', 'sign-in', 'sign in', 'login', 'logged in', 'activity per user', 'activity by user'],
  'sys.devices': ['device information', 'device list', 'terminal list', 'list of terminals', 'list of devices', 'list of readers', 'terminal details'],
  'sys.settings': ['system parameter', 'system settings', 'configuration', 'how the system is set up'],
  'sys.alerts': ['alerts sent', 'email log', 'emails sent', 'system alert', 'notifications sent'],
  'shift.roster': ['roster', 'rostered', 'shift schedule', 'scheduled shifts', 'who is working', 'working when'],
  'shift.hours': ['rostered hours', 'hours rostered', 'shifts per person', 'shifts by person', 'scheduled hours'],
  'shift.leave': ['leave', 'time off', 'on holiday', 'annual leave'],
};
/** Offered when nothing in the description points at a report. */
const COMMON = ['tna.late', 'tna.absent', 'tna.overtime', 'tna.hours', 'tna.timesheet', 'shift.roster', 'transactions', 'onsite', 'compliance', 'alarms', 'sys.devices', 'admin.audit', 'admin.users', 'masterfile', 'inactivity'];
const PERIOD_WORDS: [string, string[]][] = [['today', ['today', 'so far today', 'this morning']], ['yesterday', ['yesterday']], ['lastWeek', ['last week', 'previous week', 'past week']], ['thisMonth', ['this month', 'month to date', 'so far this month']],
  ['lastMonth', ['last month', 'previous month', 'past month']], ['last7', ['last 7 days', 'last seven days', 'past 7 days', 'this week', 'past seven days']], ['last30', ['last 30 days', 'last thirty days', 'past 30 days']], ['ask', ['any period', 'choose the dates', 'ask me', 'date range', 'between dates', 'custom period']]];
const GROUP_COL: Record<string, string[]> = { department: ['department'], branch: ['branch'], company: ['company'], person: ['name', 'person'], employee: ['name', 'person'], name: ['name', 'person'], area: ['area'], door: ['device'], device: ['device'], terminal: ['device'], reader: ['device'], day: ['date'], date: ['date'], shift: ['shift'], type: ['kind', 'dayType', 'userType'], user: ['user', 'username'], action: ['action'], screen: ['screen'], make: ['vendor'] };
/** Columns that hold an amount, which a grouped report adds up. */
const MEASURE = /^(lateMin|earlyMin|workedHours|normalHours|overtimeHours|sundayHours|holidayHours|awayMin|overMin|varianceMin|scheduledHours|daysWorked|violations|entries|exits|granted|denied|total|employee|contractor|visitor|items|valid|due|expired|count|hours|shifts|days|leaveDays|signIns|failedSignIns|changes|exports|activeDays|attempts)$/;
/** The amount each report is mostly about: what "more than 15" and "highest first" refer to. */
const MAIN: Record<string, string> = { 'tna.late': 'lateMin', 'tna.early': 'earlyMin', 'tna.overtime': 'overtimeHours', 'tna.hours': 'overtimeHours', 'tna.timesheet': 'workedHours', 'tna.present': 'workedHours', 'tna.breaks': 'overMin', 'tna.scheduled': 'varianceMin', 'tna.firstinlastout': 'workedHours', apbcount: 'violations', devices: 'denied', headcount: 'total', compliance: 'daysLeft', compliancesummary: 'expired', 'admin.activity': 'changes', 'shift.hours': 'hours', 'shift.roster': 'hours' };
