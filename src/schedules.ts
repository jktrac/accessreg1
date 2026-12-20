// Reports emailed on a schedule: daily, weekly or monthly at a set time of day (site time), as PDF and/or CSV.
import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import { getNaming, fileBase } from './filenames.ts';
import { HttpError } from './service.ts';
import { EMAIL } from './mail.ts';

/** Each user account with the address its notices and reports go to: the account's own, or that of the person on file it is linked to. */
export function accountEmails(store: Store, tenant: string): { username: string; email?: string }[] {
  return (store.listAdmins(tenant) as any[]).map(a => { const own = typeof a.email === 'string' && EMAIL.test(a.email) ? a.email : undefined, p = a.selfId || a.personId ? store.getPerson(tenant, a.selfId ?? a.personId) : undefined;
    return { username: a.username, email: own ?? (p?.email && EMAIL.test(p.email) ? p.email : undefined) }; });
}
import { REPORT_DEFS, runReport, reportPdf, reportXlsx, reportCsvLocal, reportSubtitle, siteOffset, type ReportContext, type ReportParams } from './reports.ts';

const DAY = 86_400_000, MAX_ATTACH = 10 * 1024 * 1024;
export const PERIODS: Record<string, string> = { today: 'Today so far', yesterday: 'Yesterday', last7: 'Last 7 days', lastWeek: 'Last week (Monday to Sunday)', thisMonth: 'This month so far', lastMonth: 'Last month', last30: 'Last 30 days' };
const FILTER_KEYS = ['userId', 'deviceId', 'areaId', 'type', 'personKind', 'department', 'company', 'branch'] as const;
export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface ReportSchedule {
  id: string; name: string; report: string; params: ReportParams; period?: string;
  frequency: 'daily' | 'weekly' | 'monthly'; time: string; weekday?: number; monthDay?: number;
  format: 'pdf' | 'csv' | 'xlsx' | 'both'; recipients: string[]; /** User accounts that receive it, at the address on each account. */ users?: string[]; skipEmpty: boolean; enabled: boolean;
  nextRunAt?: string; lastRunAt?: string; lastResult?: string;
}

/** Start and end (UTC instants) of a named period, counted in whole days of the site's own time. */
export function periodRange(period: string, now: number, off: number): { from: string; to: string } {
  const l = new Date(now + off * 60_000), y = l.getUTCFullYear(), mo = l.getUTCMonth(), d = l.getUTCDate();
  const day0 = Date.UTC(y, mo, d), utc = (ms: number) => new Date(ms - off * 60_000).toISOString();   // day0: local midnight, held as if it were UTC
  const span = (a: number, b: number) => ({ from: utc(a), to: utc(b - 1) });                          // b is exclusive
  switch (period) {
    case 'today': return { from: utc(day0), to: new Date(now).toISOString() };
    case 'yesterday': return span(day0 - DAY, day0);
    case 'last7': return span(day0 - 7 * DAY, day0);
    case 'last30': return span(day0 - 30 * DAY, day0);
    case 'lastWeek': { const mon = day0 - ((l.getUTCDay() + 6) % 7) * DAY; return span(mon - 7 * DAY, mon); }
    case 'thisMonth': return { from: utc(Date.UTC(y, mo, 1)), to: new Date(now).toISOString() };
    case 'lastMonth': return span(Date.UTC(y, mo - 1, 1), Date.UTC(y, mo, 1));
    default: throw new HttpError(400, 'unknown period');
  }
}
/** The first run time strictly after `after`. */
export function nextRun(s: Pick<ReportSchedule, 'frequency' | 'time' | 'weekday' | 'monthDay'>, after: number, off: number): number {
  const [hh, mm] = s.time.split(':').map(Number), l = new Date(after + off * 60_000);
  for (let i = 0; i < 400; i++) {
    const t = Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate() + i, hh, mm), day = new Date(t);
    if (s.frequency === 'weekly' && day.getUTCDay() !== s.weekday) continue;
    if (s.frequency === 'monthly' && day.getUTCDate() !== s.monthDay) continue;
    if (t - off * 60_000 > after) return t - off * 60_000;
  }
  throw new Error('no next run time');
}

export class ReportScheduler {
  /** Set when licensing is on. */
  licensed?: (tenant: string) => boolean;
  private store: Store; private ctx: ReportContext; private mailReady: (tenant: string) => boolean; private running = false;
  constructor(ctx: ReportContext, mailReady: (tenant: string) => boolean) { this.store = ctx.store; this.ctx = ctx; this.mailReady = mailReady; }

  list(tenant: string): ReportSchedule[] { const raw = this.store.getSetting(tenant, 'report.schedules'); return raw ? JSON.parse(raw) : []; }
  private put(tenant: string, all: ReportSchedule[]) { this.store.setSetting(tenant, 'report.schedules', JSON.stringify(all)); }

  save(tenant: string, input: any, actor = 'system', now = Date.now()): ReportSchedule {
    const all = this.list(tenant), old = input?.id ? all.find(s => s.id === input.id) : undefined;
    if (input?.id && !old) throw new HttpError(404, 'schedule not found');
    const name = String(input?.name ?? '').trim().slice(0, 80); if (!name) throw new HttpError(400, 'give the schedule a name');
    const def = REPORT_DEFS[input?.report]; if (!def || (input?.report?.startsWith('tna.') && !this.ctx.tna) || (input?.report?.startsWith('shift.') && !this.ctx.shiftreg)) throw new HttpError(400, 'choose a report');
    if (input.report === 'masterfile') throw new HttpError(400, 'the people details report holds ID numbers and is not sent by email. Download it instead.');
    const params: ReportParams = {};
    for (const k of FILTER_KEYS) { const v = input.params?.[k]; if (v !== undefined && v !== null && String(v).trim() !== '' && def.filters.includes(k)) (params as any)[k] = String(v).trim().slice(0, 100); }
    if (def.needs === 'days') params.days = Math.min(Math.max(Math.round(Number(input.params?.days ?? 30)) || 30, 1), 365);
    let period: string | undefined;
    if (def.needs === 'period') { period = String(input.period ?? ''); if (!PERIODS[period]) throw new HttpError(400, 'choose the period the report covers'); }
    const frequency = input.frequency; if (!['daily', 'weekly', 'monthly'].includes(frequency)) throw new HttpError(400, 'choose daily, weekly or monthly');
    const time = String(input.time ?? ''); if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new HttpError(400, 'the time must look like 06:30');
    const weekday = Number(input.weekday), monthDay = Number(input.monthDay);
    if (frequency === 'weekly' && !(Number.isInteger(weekday) && weekday >= 0 && weekday <= 6)) throw new HttpError(400, 'choose the day of the week');
    if (frequency === 'monthly' && !(Number.isInteger(monthDay) && monthDay >= 1 && monthDay <= 28)) throw new HttpError(400, 'the day of the month must be 1 to 28');
    const format = input.format ?? 'pdf'; if (!['pdf', 'csv', 'xlsx', 'both'].includes(format)) throw new HttpError(400, 'choose PDF, Excel, CSV, or PDF and CSV');
    const recipients = [...new Set((Array.isArray(input.recipients) ? input.recipients : String(input.recipients ?? '').split(/[,;\s]+/)).map((x: any) => String(x).trim().toLowerCase()).filter(Boolean))] as string[];
    const names = new Set((this.store.listAdmins(tenant) as any[]).map(a => a.username)), users = [...new Set(Array.isArray(input.users) ? input.users.map((u: unknown) => String(u)) : [])] as string[];
    const gone = users.find(u => !names.has(u)); if (gone) throw new HttpError(400, `there is no user "${gone}"`);
    if (!recipients.length && !users.length) throw new HttpError(400, 'add at least one email address, or tick at least one user');
    if (recipients.length > 20) throw new HttpError(400, 'at most 20 addresses');
    const bad = recipients.find(r => !EMAIL.test(r)); if (bad) throw new HttpError(400, `"${bad}" is not an email address`);
    if (!old && all.length >= 20) throw new HttpError(400, 'at most 20 scheduled reports');
    const s: ReportSchedule = { id: old?.id ?? randomUUID(), name, report: input.report, params, period, frequency, time, weekday: frequency === 'weekly' ? weekday : undefined, monthDay: frequency === 'monthly' ? monthDay : undefined,
      format, recipients, users: users.length ? users : undefined, skipEmpty: !!input.skipEmpty, enabled: input.enabled !== false, lastRunAt: old?.lastRunAt, lastResult: old?.lastResult };
    s.nextRunAt = new Date(nextRun(s, now, siteOffset(this.store, tenant))).toISOString();
    this.put(tenant, [...all.filter(x => x.id !== s.id), s].sort((a, b) => a.name.localeCompare(b.name)));
    this.store.audit(tenant, actor, old ? 'report.schedule.update' : 'report.schedule.create', { name, report: s.report, recipients: recipients.length });
    return s;
  }
  remove(tenant: string, id: string, actor = 'system') {
    const all = this.list(tenant), s = all.find(x => x.id === id); if (!s) throw new HttpError(404, 'schedule not found');
    this.put(tenant, all.filter(x => x.id !== id)); this.store.audit(tenant, actor, 'report.schedule.delete', { name: s.name });
  }

  /** Build the report and put the email in the queue. Returns a sentence saying what happened. */
  private send(tenant: string, s: ReportSchedule, now: number): string {
    if (this.licensed && !this.licensed(tenant)) return 'Not sent: scheduled reports are not part of your licence.';
    if (!this.mailReady(tenant)) return 'Not sent: no mail server is set up (Settings).';
    const off = siteOffset(this.store, tenant), range = s.period ? periodRange(s.period, now, off) : {};
    const r = runReport(this.ctx, tenant, s.report, { ...s.params, ...range }, now);
    if (!r.rows.length && s.skipEmpty) return 'Nothing to report, so no email was sent.';
    const stamp = new Date(now + off * 60_000).toISOString().slice(0, 10);
    // the account's naming convention if it has one (produced by "system"); otherwise the schedule's own name and the date, as before
    const base = fileBase(getNaming(this.store, tenant), { plain: `${s.name.replace(/[^A-Za-z0-9 _-]/g, '').trim() || 'report'} ${stamp}`, label: r.label, by: 'system', now, offset: off });
    let files: { filename: string; contentType: string; base64: string }[] = [];
    if (s.format === 'xlsx') files.push({ filename: base + '.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: reportXlsx(this.store, tenant, r, now).toString('base64') });
    else if (s.format !== 'csv') files.push({ filename: base + '.pdf', contentType: 'application/pdf', base64: reportPdf(this.store, tenant, r, now).toString('base64') });
    if (s.format === 'csv' || s.format === 'both') files.push({ filename: base + '.csv', contentType: 'text/csv; charset=utf-8', base64: Buffer.from(reportCsvLocal(this.store, tenant, r), 'utf8').toString('base64') });
    let note = '';
    if (files.reduce((n, f) => n + f.base64.length, 0) > MAX_ATTACH) {            // too big for most mailboxes: keep the smallest file that fits
      files = files.filter(f => f.base64.length <= MAX_ATTACH).sort((a, b) => a.base64.length - b.base64.length).slice(0, 1);
      if (!files.length) return `Not sent: the report is too large to email (${r.rows.length} rows). Narrow the period or the filters.`;
      note = '\nThe other file was too large to email and was left out.';
    }
    const text = [`${r.label}: ${s.name}`, ...reportSubtitle(r, off), `${r.rows.length} row(s).` + (r.truncated ? ' The report was cut off at its row limit.' : ''), '',
      r.rows.length ? 'The report is attached.' : 'There is nothing to report for this period. The attached report is empty.', note.trim(), '', 'This email was sent automatically by TracRegisterOne.'].filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n');
    const to = [...new Set([...s.recipients, ...accountEmails(this.store, tenant).filter(u => u.email && s.users?.includes(u.username)).map(u => u.email!.toLowerCase())])];
    if (!to.length) return 'Not sent: none of the users chosen has an email address. Add one under Users.';
    this.store.queueEmail(tenant, { to, subject: `${s.name} (${stamp})`, text, rule: 'Report: ' + s.name, at: new Date(now).toISOString(), files: files.map(f => f.filename), attachments: files }, now);
    return `Queued for ${to.length} recipient(s): ${r.rows.length} row(s).`;
  }
  private finish(tenant: string, id: string, now: number, result: string, advance: boolean) {
    const all = this.list(tenant), s = all.find(x => x.id === id); if (!s) return;
    s.lastRunAt = new Date(now).toISOString(); s.lastResult = result.slice(0, 300);
    if (advance) s.nextRunAt = new Date(nextRun(s, now, siteOffset(this.store, tenant))).toISOString();
    this.put(tenant, all);
  }
  runNow(tenant: string, id: string, actor = 'system', now = Date.now()): { result: string } {
    const s = this.list(tenant).find(x => x.id === id); if (!s) throw new HttpError(404, 'schedule not found');
    let result: string; try { result = this.send(tenant, s, now); } catch (e: any) { result = 'Failed: ' + String(e?.message ?? e); }
    this.finish(tenant, id, now, result, false); this.store.audit(tenant, actor, 'report.schedule.run', { name: s.name, result });
    return { result };
  }
  /** Run whatever is due. A run missed by more than a day (the server was off) is skipped, not sent late. */
  tick(now = Date.now()): number {
    if (this.running) return 0;
    this.running = true; let ran = 0;
    try {
      for (const tenant of this.store.tenants()) for (const s of this.list(tenant)) {
        if (!s.enabled || !s.nextRunAt || Date.parse(s.nextRunAt) > now) continue;
        let result: string;
        if (now - Date.parse(s.nextRunAt) > DAY) result = 'Skipped: the server was not running at the scheduled time.';
        else { try { result = this.send(tenant, s, now); ran++; } catch (e: any) { result = 'Failed: ' + String(e?.message ?? e); } }
        this.finish(tenant, s.id, now, result, true);
      }
    } finally { this.running = false; }
    return ran;
  }
}
