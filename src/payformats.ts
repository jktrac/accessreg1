import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { TnaService } from './tna.ts';
import type { PayPeriodService } from './payperiods.ts';
import type { HourCategoryService } from './hourcats.ts';
import type { NoteService } from './notes.ts';
import type { JobCostService } from './jobcost.ts';

/**
 * The payroll file formats of the legacy Time Register, produced for a pay period.
 *
 * The legacy files have ten columns of hours: Normal, OT1, OT2, OT3, Other, and five more that the client named (Sick, Public
 * holiday, Leave and so on). Each hour category is given one of those columns; time with no category goes by its built-in name.
 * Every format is refused on the same grounds as the payroll export: a missing clocking, or days not approved or sealed where
 * that is required.
 */
export const COLUMNS = ['normal', 'ot1', 'ot2', 'ot3', 'other', 'a', 'b', 'c', 'd', 'e'] as const;
export type Column = typeof COLUMNS[number];
export const COLUMN_NAMES: Record<Column, string> = { normal: 'Normal', ot1: 'OT1', ot2: 'OT2', ot3: 'OT3', other: 'Other', a: 'Extra A', b: 'Extra B', c: 'Extra C', d: 'Extra D', e: 'Extra E' };
/** Where time with no category goes unless it is changed. */
const BUILT_IN: Record<string, Column> = { NORMAL: 'normal', OVERTIME: 'ot1', SUNDAY: 'ot2', HOLIDAY: 'ot2', NIGHT: 'other' };
export const FORMATS: Record<string, { name: string; file: string; needs: string }> = {
  standard: { name: 'Time Register standard (Pay.txt)', file: 'Pay.txt', needs: 'One line per person: employee number and the columns of hours.' },
  paywell: { name: 'Paywell', file: 'transpay2.txt', needs: 'Fixed-width lines, one per person and column that has hours and a Paywell code. Needs the payroll number, the codes, and a cost centre on each person.' },
  nautilus: { name: 'Nautilus', file: 'Nautilus.txt', needs: 'Daily hours for a pay period of exactly 7 days, with sick days and other hours on a second line.' },
  adcorp: { name: 'Adcorp', file: 'AdcorpExport.csv', needs: 'A pay period of exactly 7 days: the hours, and first clocking, breaks and last clocking for each day.' },
  dwaf: { name: 'DWAF', file: 'DWAFPayRollExport.csv', needs: 'Pay groups named Admin hourly, Construction hourly, Admin monthly, Construction monthly or Technical; the cost centre stands in for the report centre.' },
  vipleave: { name: 'VIP leave batch (LEAVE.ASC)', file: 'LEAVE.ASC', needs: 'Notes in the period whose note type has a VIP leave type and reason.' },
  paywellcost: { name: 'Paywell by activity', file: 'transpay2.txt', needs: 'Job costing switched on. As Paywell, with one set of lines for each activity a person worked on and the activity\'s job reference as the cost code.' },
  vipcost: { name: 'VIP job costing', file: 'transpay2.txt', needs: 'Job costing switched on, the VIP transaction codes, and for each person an occupation, a project (from the terminal or set by hand) and an activity or cost centre.' },
  emwin: { name: 'Emwin job costing', file: 'transpay2.txt', needs: 'Job costing switched on, and for each person an occupation, a project (from the terminal or set by hand) and an activity or cost centre.' },
  buildsmart: { name: 'Buildsmart (CLOCKCARDBATCH.txt)', file: 'CLOCKCARDBATCH.txt', needs: 'Job costing switched on, the Buildsmart payroll and activity, and a job reference (the contract) on each activity.' },
};
/** A number as Visual Basic's Str() wrote it, trimmed: no leading nought before the point (.5, 8, 8.25). The Emwin file was written this way. */
export const vbStr = (min: number) => { const v = String(Number((min / 60).toFixed(2))); return v.startsWith('0.') ? v.slice(1) : v.startsWith('-0.') ? '-' + v.slice(2) : v; };
export interface PayFormatSettings {
  /** Employee numbers shorter than six characters are filled up with zeros (000123) or with spaces. */
  pad: 'zeros' | 'spaces';
  /** The column of each hour category, by category id, or by built-in code for time with no category. */
  columns: Record<string, Column>;
  paywell: { payrollNumber: string; /** One code per column, in the order of COLUMNS. A column with no code is left out of the file. */ codes: string[] };
  vip: { company: string; /** Per note type id: the VIP leave type (one character) and leave reason (up to four). */ leave: Record<string, { type: string; reason: string }> };
}

const DAY = 86_400_000;
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
/** Hours as the legacy files write them: two spaces, three digits, two decimals ("  008.50"); a minus sign takes the second space. */
export const legacyHours = (min: number) => { const s = (Math.abs(min) / 60).toFixed(2).padStart(6, '0'); return (min < 0 ? ' -' : '  ') + s; };
const fit = (s: unknown, n: number) => String(s ?? '').trim().slice(0, n).padEnd(n, ' ');
const clean = (s: unknown) => String(s ?? '').replace(/[\r\n"]/g, ' ').trim();

export class PayFormatService {
  /** Job costing, when it is there: the activity formats need it. */ jobcost?: JobCostService;
  private svc: AccessService; private tna: TnaService; private pay: PayPeriodService; private hours: HourCategoryService; private notes?: NoteService;
  constructor(svc: AccessService, tna: TnaService, pay: PayPeriodService, hours: HourCategoryService, notes?: NoteService) { this.svc = svc; this.tna = tna; this.pay = pay; this.hours = hours; this.notes = notes; }
  private get store() { return this.svc.store; }

  settings(tenant: string): PayFormatSettings {
    let v: any = {}; try { v = JSON.parse(this.store.getSetting(tenant, 'tna.payformats') ?? '{}'); } catch { /* start afresh */ }
    return { pad: v.pad === 'spaces' ? 'spaces' : 'zeros', columns: { ...BUILT_IN, ...(v.columns ?? {}) }, paywell: { payrollNumber: v.paywell?.payrollNumber ?? '', codes: COLUMNS.map((_, i) => v.paywell?.codes?.[i] ?? '') }, vip: { company: v.vip?.company ?? '003', leave: v.vip?.leave ?? {} } };
  }
  set(tenant: string, input: any, actor: string): PayFormatSettings {
    const cats = new Set(this.hours.settings(tenant).categories.map(c => c.id)), types = new Set((this.notes?.types(tenant) ?? []).map(t => t.id)), columns: Record<string, Column> = {};
    for (const [k, c] of Object.entries(input?.columns ?? {})) { if (c === '' || c === null) continue; if (!(k in BUILT_IN) && !cats.has(k)) continue; if (!COLUMNS.includes(c as Column)) throw new HttpError(400, 'a column is Normal, OT1, OT2, OT3, Other or Extra A to E'); columns[k] = c as Column; }
    for (const k of Object.keys(BUILT_IN)) if (input?.columns && (input.columns[k] === '' || input.columns[k] === null)) columns[k] = '' as any;   // time with no category, deliberately left out of the files
    const payrollNumber = String(input?.paywell?.payrollNumber ?? '').trim(); if (!/^[A-Za-z0-9]{0,10}$/.test(payrollNumber)) throw new HttpError(400, 'the Paywell payroll number is up to 10 letters or digits');
    const codes = COLUMNS.map((_, i) => { const c = String(input?.paywell?.codes?.[i] ?? '').trim(); if (!/^[A-Za-z0-9]{0,10}$/.test(c)) throw new HttpError(400, 'a Paywell code is up to 10 letters or digits'); return c; });
    const company = String(input?.vip?.company ?? '003').trim(); if (!/^[A-Za-z0-9]{1,3}$/.test(company)) throw new HttpError(400, 'the VIP company code is 1 to 3 letters or digits');
    const leave: PayFormatSettings['vip']['leave'] = {};
    for (const [k, v] of Object.entries<any>(input?.vip?.leave ?? {})) { if (!types.has(k)) continue; const type = String(v?.type ?? '').trim(), reason = String(v?.reason ?? '').trim(); if (!type && !reason) continue; if (!/^[A-Za-z0-9]$/.test(type)) throw new HttpError(400, 'a VIP leave type is one letter or digit'); if (!/^[A-Za-z0-9]{1,4}$/.test(reason)) throw new HttpError(400, 'a VIP leave reason is 1 to 4 letters or digits'); leave[k] = { type, reason }; }
    const s = { pad: input?.pad === 'spaces' ? 'spaces' : 'zeros', columns, paywell: { payrollNumber, codes }, vip: { company, leave } };
    this.store.setSetting(tenant, 'tna.payformats', JSON.stringify(s)); this.store.audit(tenant, actor, 'tna.payformats', { pad: s.pad, columns: Object.keys(columns).length, paywellCodes: codes.filter(Boolean).length, vipLeaveTypes: Object.keys(leave).length });
    return this.settings(tenant);
  }

  /** The ten columns of hours, in minutes, for each person of the pay period's group. Hours in a category with no column are counted in `left`. */
  columnsFor(tenant: string, periodId: string, now = Date.now()) {
    const s = this.settings(tenant), t = this.hours.periodTotals(tenant, periodId, now), by = new Map<string, { personId: string; employeeNo: string; name: string; col: Record<Column, number>; left: number }>();
    for (const r of t.rows) { let x = by.get(r.personId); if (!x) { x = { personId: r.personId, employeeNo: r.employeeNo, name: r.name, col: Object.fromEntries(COLUMNS.map(c => [c, 0])) as Record<Column, number>, left: 0 }; by.set(r.personId, x); }
      const c = s.columns[r.categoryId || r.code]; if (c && COLUMNS.includes(c)) x.col[c] += r.totalMin; else x.left += r.totalMin; }
    return { period: t.period, group: t.group, people: [...by.values()].sort((a, b) => a.employeeNo.localeCompare(b.employeeNo, undefined, { numeric: true }) || a.name.localeCompare(b.name)) };
  }

  /** The file of one format for a pay period: its name, its text, and anything left out with the reason. */
  file(tenant: string, format: string, periodId: string, actor: string, now = Date.now(), extra: { week?: string } = {}): { name: string; content: string; lines: number; problems: string[] } {
    const def = FORMATS[format]; if (!def) throw new HttpError(400, 'no such payroll format');
    this.pay.payroll(tenant, periodId, now);                             // refused, with the names, on the same grounds as the payroll export
    const s = this.settings(tenant), { period, group, people } = this.columnsFor(tenant, periodId, now), persons = new Map(this.store.listPeople(tenant).map(p => [p.id, p])), problems: string[] = [], out: string[] = [];
    const emp6 = (e: string) => e.length >= 6 ? e : (s.pad === 'zeros' ? '0' : ' ').repeat(6 - e.length) + e, extras = people.some(p => (['a', 'b', 'c', 'd', 'e'] as const).some(c => p.col[c])), week = (Date.parse(period.to) - Date.parse(period.from)) / DAY === 6;
    const left = people.filter(p => p.left > 0); if (left.length && format !== 'vipleave') problems.push(`${left.length} ${left.length === 1 ? 'person has' : 'people have'} hours in a category with no column, which are not in the file: ${left.slice(0, 5).map(p => p.name).join(', ')}${left.length > 5 ? ', …' : ''}`);
    const noNumber = people.filter(p => !p.employeeNo); if (noNumber.length) problems.push(`${noNumber.length} ${noNumber.length === 1 ? 'person has' : 'people have'} no employee number: ${noNumber.slice(0, 5).map(p => p.name).join(', ')}${noNumber.length > 5 ? ', …' : ''}`);
    const days = () => { if (!week) throw new HttpError(400, `the ${def.name} file needs a pay period of exactly 7 days; ${period.name} runs from ${period.from} to ${period.to}`); const rows = this.tna.timesheet(tenant, period.from, period.to, undefined, now), m = new Map<string, typeof rows[number]>(); for (const r of rows) m.set(r.personId + '|' + r.date, r); return { dates: Array.from({ length: 7 }, (_, i) => addDays(period.from, i)), row: (pid: string, d: string) => m.get(pid + '|' + d) }; };
    const off = this.tna.rules(tenant).tzOffsetMinutes, clock = (iso?: string) => iso ? new Date(Date.parse(iso) + off * 60_000).toISOString().slice(11, 16) : '', hhmm = (min: number) => min ? `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}` : '';

    if (format === 'standard') {
      for (const p of people) out.push(emp6(p.employeeNo) + ',' + (['normal', 'ot1', 'ot2', 'ot3', 'other'] as const).map(c => legacyHours(p.col[c]) + ',').join('') + (extras ? (['a', 'b', 'c', 'd', 'e'] as const).map(c => legacyHours(p.col[c]) + ',').join('') : '') + '  000.00,' + '00');
    } else if (format === 'paywell') {
      if (!s.paywell.codes.some(Boolean)) throw new HttpError(400, 'give the Paywell codes first (Settings, Time Register, Payroll formats)');
      for (const p of people) { const emp = ('0000000000' + p.employeeNo).slice(-6), cost = persons.get(p.personId)?.costCentre ?? '';
        if (!cost.trim()) { problems.push(`${p.name} (${p.employeeNo || 'no number'}) has no cost centre and is not in the file`); continue; }
        COLUMNS.forEach((c, i) => { const code = s.paywell.codes[i], v = legacyHours(p.col[c]); if (!p.col[c] || !code) return;
          out.push(s.paywell.payrollNumber + '0' + emp + '40' + code + '00000' + v.slice(2, 5) + v.slice(-2) + v.slice(0, 1) + ' ' + fit(cost, 30) + '000' + '0'.repeat(8) + '00' + '0'.repeat(10) + '0'.repeat(5) + ' ' + ' ' + '0'.repeat(8) + '0'.repeat(8) + ' '.repeat(15) + '0' + emp); }); }
    } else if (format === 'nautilus') {
      const d = days(), sickTypes = new Set((this.notes?.types(tenant) ?? []).filter(t => t.code.toUpperCase() === 'SICK').map(t => t.id)), sickDays = new Set<string>(), added = new Map<string, number>();
      for (const pid of new Set(people.map(p => p.personId))) for (const n of this.notes?.notesOf(tenant, pid) ?? []) if (sickTypes.has(n.typeId) && n.date >= period.from && n.date <= period.to) sickDays.add(pid + '|' + n.date);
      for (const e of this.hours.entries(tenant, period.from, period.to)) added.set(e.personId + '|' + e.date, (added.get(e.personId + '|' + e.date) ?? 0) + e.minutes);
      const cell = (min: number, tail: string) => { const v = min / 60; return (v > 9.99 ? ' ' : '  ') + v.toFixed(2) + tail; };
      out.push(' EMP#   D1     D2     D3     D4     D5     D6     D7  ');
      for (const p of people) { const e = p.employeeNo.length < 5 ? ' '.repeat(5 - p.employeeNo.length) + p.employeeNo : p.employeeNo; let l1 = e, l2 = e, second = false;
        for (const date of d.dates) { const r = d.row(p.personId, date), k = p.personId + '|' + date;
          if (sickDays.has(k)) { second = true; l1 += '  0.00 '; l2 += cell(added.get(k) ?? r?.scheduledMin ?? 0, 'S'); }
          else { l1 += cell(r?.normalMin ?? 0, ' '); const other = r?.nightMin ?? 0; if (other > 0) { second = true; l2 += cell(other, 'X'); } else l2 += '       '; } }
        out.push(l1); if (second) out.push(l2); }
    } else if (format === 'adcorp') {
      const d = days(), q = (v: unknown) => clean(v), hrs = (min: number) => min ? (min / 60).toFixed(2) : '', end = `${period.to.slice(8)}/${period.to.slice(5, 7)}/${period.to.slice(0, 4)}`;
      for (const p of people) { const person = persons.get(p.personId), f: string[] = [q(p.employeeNo), q(person?.costCentre), '', end, hrs(p.col.normal), hrs(p.col.ot1), hrs(p.col.ot2), hrs(p.col.ot3), hrs(p.col.other), hrs(p.col.other)];
        for (const date of d.dates) { const r = d.row(p.personId, date); f.push(clock(r?.firstIn), hhmm(r?.awayMin ?? 0), clock(r?.lastOut)); }
        f.push(''); out.push('"' + f.join('","') + '"'); }
    } else if (format === 'dwaf') {
      const hourly = ['Admin hourly', 'Construction hourly'], monthly = ['Admin monthly', 'Construction monthly', 'Technical'], h2 = (min: number) => min ? (min / 60).toFixed(2) : '';
      if (![...hourly, ...monthly].includes(group.name)) problems.push(`the pay group is called ${group.name}: this format fills its columns only for pay groups named ${[...hourly, ...monthly].join(', ')}`);
      out.push('EmployeeNumber,Name,O\\T 1.5,O\\T 2,O\\payment,(M) Hours O\\payment,(M)O\\time 1.5,(M)O\\time 1.5 Alt,(M)O\\time 2.0,(M)O\\time 2.0 Alt,ReportCentre,PayGroup');
      for (const p of people) { const centre = clean(persons.get(p.personId)?.costCentre), short = group.normalLimitMin !== undefined && p.col.normal < group.normalLimitMin ? h2(group.normalLimitMin - p.col.normal) : '', isH = hourly.includes(group.name), isM = monthly.includes(group.name);
        out.push([clean(p.employeeNo), clean(p.name).replace(/,/g, ' '), isH ? h2(p.col.ot1) : '', isH ? h2(p.col.ot2) : '', isH ? short : '', isM ? short : '', isM && centre === 'Contract' ? h2(p.col.ot1) : '', isM && centre === 'Contract Alt' ? h2(p.col.ot1) : '', isM && centre === 'Contract' ? h2(p.col.ot2) : '', isM && centre === 'Contract Alt' ? h2(p.col.ot2) : '', centre.replace(/,/g, ' '), clean(group.name).replace(/,/g, ' ')].join(',') + ','); }
    } else if (format === 'vipleave') {
      if (!this.notes) throw new HttpError(400, 'notes are not available'); if (!Object.keys(s.vip.leave).length) throw new HttpError(400, 'give the VIP leave type and reason of the note types first (Settings, Time Register, Payroll formats)');
      const inGroup = new Set(this.store.listPeople(tenant).filter(p => this.pay.groupOf(p, this.pay.settings(tenant).groups)?.id === group.id).map(p => p.id));
      const list = [...inGroup].flatMap(pid => this.notes!.notesOf(tenant, pid)).filter(n => n.date >= period.from && n.date <= period.to && s.vip.leave[n.typeId]).map(n => ({ n, p: persons.get(n.personId)! })).filter(x => x.p).sort((a, b) => (a.p.employeeNo ?? '').localeCompare(b.p.employeeNo ?? '', undefined, { numeric: true }) || (a.n.date < b.n.date ? -1 : 1));
      for (const { n, p } of list) { const m = s.vip.leave[n.typeId], e = String(p.employeeNo ?? '').trim(); if (!e || e.length > 8) { problems.push(`${p.firstName} ${p.lastName}: the employee number must be 1 to 8 characters for VIP`); continue; }
        const ymd = n.date.replace(/-/g, ''), got = n.document ? (n.document.received ? 'Y' : 'N') : ' ';
        out.push('D' + fit(s.vip.company, 3) + '@' + '1' + fit(e, 8) + m.type + '  ' + ' ' + fit(m.reason, 4) + ymd + ymd + '00001' + '0000' + ' ' + got + fit(n.document?.reference, 15) + fit(n.document?.issuedBy, 20) + fit(n.document?.practiceNo, 15) + fit(clean(n.text), 50) + 'Z'); }
    }
    if (['paywellcost', 'vipcost', 'emwin', 'buildsmart'].includes(format)) {     // the files that cost hours to activities
      const jc = this.jobcost, js = jc?.settings(tenant); if (!jc || !js?.enabled) throw new HttpError(400, 'switch job costing on first (Settings, Time Register, Job costing)');
      const rows = jc.periodCost(tenant, periodId, now).rows, hrs = (min: number) => Number((min / 60).toFixed(2)), who = (r: { name: string; employeeNo: string }) => `${r.name} (${r.employeeNo || 'no number'})`;
      const five = (r: { col: Record<Column, number> }) => [r.col.normal, r.col.ot1, r.col.ot2, r.col.ot3, r.col.other], said = (v: number[]) => ['NT', 'OT1', 'OT2', 'OT3', 'Other'].map((n, i) => `${n} ${hrs(v[i])}`).join(', ');
      if (format === 'paywellcost') {
        if (!s.paywell.codes.some(Boolean)) throw new HttpError(400, 'give the Paywell codes first (Settings, Time Register, Payroll formats)');
        for (const r of rows) { const emp = ('0000000000' + r.employeeNo).slice(-6);
          if (!r.jobReference.trim()) { if (r.totalMin) problems.push(`${who(r)}: ${r.activity ? `activity ${r.activityCode} ${r.activity} has no job reference` : 'days with no activity'}, not in the file (${said(five(r))})`); continue; }
          COLUMNS.forEach((c, i) => { const code = s.paywell.codes[i], v = legacyHours(r.col[c]); if (!r.col[c] || !code) return;
            out.push(s.paywell.payrollNumber + '0' + emp + '40' + code + '00000' + v.slice(2, 5) + v.slice(-2) + v.slice(0, 1) + ' ' + fit(r.jobReference, 30) + '000' + '0'.repeat(8) + '00' + '0'.repeat(10) + '0'.repeat(5) + ' ' + ' ' + '0'.repeat(8) + '0'.repeat(8) + ' '.repeat(15) + '0' + emp); }); }
      } else if (format === 'buildsmart') {
        if (!js.buildsmart.prl) throw new HttpError(400, 'give the Buildsmart payroll (PRL) first (Settings, Time Register, Job costing)');
        const week = String(extra.week ?? '').trim(); if (!/^[A-Za-z0-9]{1,6}$/.test(week)) throw new HttpError(400, 'give the Buildsmart week, up to 6 letters or digits');
        out.push('PRL,EMPCODE,CONTRACT,ACTIVITY,GL CODE,WEEK,DAY,NT,OT1,OT2,OT3,OT4,OT5,SHIFTS,STAMPS');
        for (const r of rows) { if (!r.jobReference.trim()) { if (r.totalMin) problems.push(`${who(r)}: ${r.activity ? `activity ${r.activityCode} ${r.activity} has no job reference (the contract)` : 'days with no activity'}, not in the file (${said(five(r))})`); continue; }
          out.push([js.buildsmart.prl, r.employeeNo, r.jobReference, js.buildsmart.activity, clean(persons.get(r.personId)?.costCentre), week, '', ...[r.col.normal, r.col.ot1, r.col.ot2, r.col.ot3, r.col.other, r.col.a, r.col.b, r.col.c].map(hrs), ''].join(',')); }
      } else {                                                                 // VIP and Emwin: per person, hours by project and cost centre (the activity's name, or else the person's own cost centre)
        if (format === 'vipcost' && !js.vipCodes[0]) throw new HttpError(400, 'give the VIP transaction code for normal time first (Settings, Time Register, Job costing)');
        const by = new Map<string, { r: typeof rows[number]; project: string; cost: string; v: number[] }>();
        for (const r of rows) { const cost = r.activity || (persons.get(r.personId)?.costCentre ?? '').trim(), k = r.personId + '|' + r.project + '|' + cost; let x = by.get(k); if (!x) { x = { r, project: r.project, cost, v: [0, 0, 0, 0, 0] }; by.set(k, x); } five(r).forEach((n, i) => { x!.v[i] += n; }); }
        for (const x of by.values()) { if (!x.v.some(n => n > 0)) continue; const occ = (persons.get(x.r.personId)?.occupation ?? '').trim(), missing = [!x.project && 'project', !occ && 'occupation', !x.cost && 'cost centre'].filter(Boolean);
          if (missing.length) { problems.push(`${who(x.r)}: no ${missing.join(', no ')}, not in the file (${said(x.v)})`); continue; }
          if (format === 'vipcost') { const e = x.r.employeeNo.trim(); if (!e || e.length > 8) { problems.push(`${x.r.name}: the employee number must be 1 to 8 characters for VIP`); continue; }
            js.vipCodes.forEach((code, i) => { if (!code) return; const h = (x.v[i] / 60).toFixed(2).padStart(6, '0');
              out.push('D' + s.vip.company + '#' + fit(e, 8) + code + ' '.repeat(9) + period.to.replace(/-/g, '') + ' '.repeat(4) + '0'.repeat(11) + ' ' + '0'.repeat(7) + h.slice(0, 3) + h.slice(-2) + ' '.repeat(29) + fit(x.project, 12) + fit(x.cost, 8) + fit(occ, 6) + ' '.repeat(4) + 'Z'); }); }
          else out.push(',,,"' + x.r.employeeNo + '",,,1,,' + x.project.slice(0, 6) + ',' + x.cost.slice(0, 4) + ',' + occ.slice(0, 4) + ',' + x.v.map(vbStr).join(',') + ',0,0'); }
      }
    }
    this.store.audit(tenant, actor, 'tna.payformats.file', { format, period: period.name, group: group.name, lines: out.length, problems: problems.length });
    return { name: def.file, content: out.length ? out.join('\r\n') + '\r\n' : '', lines: out.length, problems };
  }
}
