// The reporting structure: how a client's business is laid out, for printing reports level by level.
//
// There are seven levels a report can be arranged by: company, region, branch, division, department, work group and
// supervisor. A client uses some or all of them, calls each what it calls it, and keeps as many "views" as it needs:
// a view is a named choice of levels in an order (for example "Region, then branch, then department" for operations,
// and "Division, then supervisor" for line managers). Any report about people can then be printed by a view: the rows
// are put under a heading for each place in the structure, with a count.
//
// Where each level comes from: company, branch, division, department and work group are on the person's record.
// Region is on the record, or else the region (Users, Departments, branches and regions) that holds the person's
// branch or department. Supervisor is on the record, or else the first supervisor named for the person's department,
// then for their branch (a supervisor comes under the unit's manager).

import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import type { Person } from './types.ts';
import { HttpError } from './service.ts';
import type { ReportResult } from './reports.ts';

export const LEVELS = ['company', 'region', 'branch', 'division', 'department', 'workgroup', 'supervisor'] as const;
export type Level = typeof LEVELS[number];
export const LEVEL_NAMES: Record<Level, string> = { company: 'Company', region: 'Region', branch: 'Branch', division: 'Division', department: 'Department', workgroup: 'Work group', supervisor: 'Supervisor' };
export const LEVEL_SOURCE: Record<Level, string> = {
  company: 'The company on the person\u2019s record', region: 'The region on the person\u2019s record, or else the region that holds their branch or department', branch: 'The branch on the person\u2019s record', division: 'The division on the person\u2019s record',
  department: 'The department on the person\u2019s record', workgroup: 'The work group on the person\u2019s record', supervisor: 'The supervisor on the person\u2019s record, or else the first supervisor of their department, then of their branch' };
export interface View { id: string; name: string; levels: Level[] }
export interface Structure { levels: Record<Level, { on: boolean; label: string }>; views: View[]; defaultView?: string }

const KEY = 'reports.structure', clean = (v: unknown, n: number) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const isLevel = (v: unknown): v is Level => (LEVELS as readonly string[]).includes(v as string);

export class StructureService {
  private store: Store;
  constructor(store: Store) { this.store = store; }

  /** The structure as set up. Before anything is set up: company, branch and department are in use, with one view of the three. */
  get(tenant: string): Structure {
    let v: any = {}; try { v = JSON.parse(this.store.getSetting(tenant, KEY) ?? '{}'); } catch { v = {}; }
    const fresh = !v.levels, levels = Object.fromEntries(LEVELS.map(l => [l, { on: fresh ? ['company', 'branch', 'department'].includes(l) : v.levels?.[l]?.on === true, label: clean(v.levels?.[l]?.label, 30) || LEVEL_NAMES[l] }])) as Structure['levels'];
    const views: View[] = fresh ? [{ id: 'default', name: 'Company, branch, department', levels: ['company', 'branch', 'department'] }]
      : (Array.isArray(v.views) ? v.views : []).map((x: any) => ({ id: String(x.id), name: clean(x.name, 60), levels: (Array.isArray(x.levels) ? x.levels : []).filter((l: unknown) => isLevel(l) && levels[l].on) })).filter((x: View) => x.name && x.levels.length);
    return { levels, views, defaultView: views.some(x => x.id === v.defaultView) ? v.defaultView : views[0]?.id };
  }

  set(tenant: string, input: any, actor: string): Structure {
    const levels = Object.fromEntries(LEVELS.map(l => [l, { on: input?.levels?.[l]?.on === true, label: clean(input?.levels?.[l]?.label, 30) || LEVEL_NAMES[l] }])) as Structure['levels'];
    const labels = LEVELS.filter(l => levels[l].on).map(l => levels[l].label.toLowerCase()); if (new Set(labels).size !== labels.length) throw new HttpError(400, 'Two levels have the same name. Give each level in use its own name.');
    if (!Array.isArray(input?.views)) throw new HttpError(400, 'Send the views as a list.'); if (input.views.length > 40) throw new HttpError(400, 'At most 40 views.');
    const views: View[] = input.views.map((x: any, i: number) => {
      const name = clean(x?.name, 60); if (!name) throw new HttpError(400, `Give view ${i + 1} a name.`);
      const ls: unknown[] = Array.isArray(x?.levels) ? x.levels : []; if (!ls.length) throw new HttpError(400, `The view "${name}" has no levels. Add at least one, or remove the view.`);
      for (const l of ls) { if (!isLevel(l)) throw new HttpError(400, `The view "${name}" names a level that does not exist.`); if (!levels[l].on) throw new HttpError(400, `The view "${name}" uses ${levels[l].label}, which is not in use. Tick it under Levels first, or take it out of the view.`); }
      if (new Set(ls).size !== ls.length) throw new HttpError(400, `The view "${name}" has the same level twice.`);
      return { id: typeof x?.id === 'string' && /^[\w-]{1,40}$/.test(x.id) ? x.id : randomUUID(), name, levels: ls as Level[] };
    });
    const names = views.map(v => v.name.toLowerCase()); if (new Set(names).size !== names.length) throw new HttpError(400, 'Two views have the same name.');
    if (new Set(views.map(v => v.id)).size !== views.length) throw new HttpError(400, 'Two views have the same identity. Remove one and add it again.');
    const defaultView = views.some(v => v.id === input?.defaultView) ? input.defaultView : views[0]?.id;
    this.store.setSetting(tenant, KEY, JSON.stringify({ levels, views, defaultView }));
    this.store.audit(tenant, actor, 'reports.structure', { levels: LEVELS.filter(l => levels[l].on).map(l => levels[l].label).join(', '), views: views.map(v => v.name).join('; ') });
    return this.get(tenant);
  }

  /** Where a person sits at each level. Empty where their record does not say. */
  placer(tenant: string): (p: Person) => Record<Level, string> {
    let org: any = {}; try { org = JSON.parse(this.store.getSetting(tenant, 'org') ?? '{}'); } catch { org = {}; }
    const regions: any[] = [...(org.regions ?? [])].sort((a, b) => String(a.name).localeCompare(String(b.name))), units = org.units ?? {}, people = new Map(this.store.listPeople(tenant).map(p => [p.id, `${p.firstName} ${p.lastName}`.trim()] as const));
    // a supervisor is not put under themselves: they come under the unit's manager, and the manager under nobody here
    const lead = (me: string, kind: string, name?: string) => { const l = name ? units[`${kind}:${name}`] : undefined; if (!l || l.managerId === me) return ''; const sups: string[] = l.supervisorIds ?? [], id = sups.includes(me) ? l.managerId : sups.find(x => people.has(x)); return id && people.has(id) ? people.get(id)! : ''; };
    return p => { const x = p as any; return {
      company: (p.company ?? '').trim(), branch: (p.branch ?? '').trim(), department: (p.department ?? '').trim(), division: String(x.division ?? '').trim(), workgroup: String(x.workGroup ?? '').trim(),
      region: String(x.region ?? '').trim() || (regions.find(r => (!!p.branch && (r.branches ?? []).includes(p.branch)) || (!!p.department && (r.departments ?? []).includes(p.department)))?.name ?? ''),
      supervisor: String(x.supervisor ?? '').trim() || lead(p.id, 'department', p.department) || lead(p.id, 'branch', p.branch) }; };
  }

  /**
   * Puts a report's rows in the order of a view and notes, on each row, where it sits (`__s`: one value for each level
   * of the view). The writers turn that into headings (screen and PDF) or leading columns (CSV and Excel).
   * A row is matched to its person by the person's identity where the row carries it, else by employee number, else
   * by a name that only one person has.
   */
  arrange(tenant: string, r: ReportResult, viewId: string): ReportResult {
    const s = this.get(tenant), view = s.views.find(v => v.id === viewId); if (!view) throw new HttpError(400, 'That reporting view does not exist any more. Choose another under "Print by".');
    const people = this.store.listPeople(tenant), byId = new Map(people.map(p => [p.id, p] as const)), place = this.placer(tenant);
    const once = (key: (p: Person) => string) => { const m = new Map<string, Person | null>(); for (const p of people) { const k = key(p).toLowerCase(); if (!k) continue; m.set(k, m.has(k) ? null : p); } return m; };
    const byNo = once(p => (p.employeeNo ?? '').trim()), byName = once(p => `${p.firstName} ${p.lastName}`.trim());
    const personOf = (row: any): Person | undefined => byId.get(row.personId) ?? byId.get(row.userId) ?? (row.employeeNo ? byNo.get(String(row.employeeNo).trim().toLowerCase()) ?? undefined : undefined)
      ?? byName.get(String(row.name ?? row.person ?? (row.firstName !== undefined ? `${row.firstName} ${row.lastName ?? ''}` : '')).trim().toLowerCase()) ?? undefined;
    const rows = r.rows.map((row, i) => { const p = personOf(row), at = p ? place(p) : undefined; return { row, i, path: view.levels.map(l => at?.[l] ?? ''), known: !!p }; });
    // by each level in turn; a place with no name comes after the named ones; within a place the report's own order is kept
    rows.sort((a, b) => { for (let k = 0; k < view.levels.length; k++) { const x = a.path[k], y = b.path[k]; if (x === y) continue; if (!x) return 1; if (!y) return -1; return x.localeCompare(y, undefined, { sensitivity: 'base', numeric: true }); } return a.i - b.i; });
    const labels = view.levels.map(l => s.levels[l].label);
    return { ...r, rows: rows.map(x => ({ ...x.row, __s: x.path.map((v, k) => v || (x.known ? `No ${labels[k].toLowerCase()}` : 'Not a person on file')) })), filters: [...r.filters, `Printed by ${view.name} (${labels.join(', ').toLowerCase()})`], structure: { view: view.name, labels } };
  }
}

/** Whether a report is about people one row at a time, so that it can be printed by the reporting structure. */
export function structurable(group: string, columns: readonly (readonly [string, string])[]): boolean {
  return ['Access Reports', 'Time and Attendance Reports', 'Shift/Scheduling Reports'].includes(group) && columns.some(([k]) => k === 'name' || k === 'person' || k === 'firstName');
}

/** For a file of data (CSV, Excel): the levels become the first columns, so the file can be filtered and pivoted. */
export function withLevelColumns(r: ReportResult): ReportResult {
  if (!r.structure) return r;
  const keys = r.structure.labels.map((_, i) => '__s' + i);
  return { ...r, columns: [...r.structure.labels.map((l, i) => [keys[i], l] as const), ...r.columns], rows: r.rows.map(row => ({ ...Object.fromEntries(keys.map((k, i) => [k, row.__s?.[i] ?? ''])), ...row })) };
}

/** For paper and the screen: where a new heading starts. `at[i]` is the heading printed above row i. */
export function sections(r: ReportResult): Record<number, string> {
  const out: Record<number, string> = {}; if (!r.structure) return out;
  const key = (row: any) => (row.__s ?? []).join('\u0001'); let start = 0;
  const close = (end: number) => { if (end > start) out[start] = r.structure!.labels.map((l, k) => `${l}: ${r.rows[start].__s?.[k] ?? ''}`).join('  \u203a  ') + `   (${end - start})`; };
  for (let i = 1; i <= r.rows.length; i++) if (i === r.rows.length || key(r.rows[i]) !== key(r.rows[start])) { close(i); start = i; }
  return out;
}
