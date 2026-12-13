// The alarm panel: events that need a person to look, kept open until a guard records what it was.
//
// An account chooses which kinds of event raise an alarm. While an alarm for a terminal is open, more events of the same
// kind there are counted on it, not raised again, so a door that keeps reporting does not fill the panel.
// A guard acknowledges an alarm ("I am on it") and resolves it by picking an issue from the account's own list and
// adding notes. Who did what, and when, stays on the alarm.
import type { AccessEvent } from './types.ts';
import { HttpError, type AccessService } from './service.ts';

/** Kinds of event that can raise an alarm, in the words the panel uses. */
export const ALARM_EVENTS: Record<string, string> = {
  door_forced: 'Door forced open', door_held_open: 'Door held open', tamper: 'Terminal tampered with', duress: 'Duress signal', power_fail: 'Power failure at the terminal',
  device_offline: 'Terminal offline', antipassback: 'Anti-passback breach', area_full: 'Occupancy limit reached', access_denied: 'Access refused',
};
/** Raised whatever is ticked: a person on the block list used, or tried to use, a terminal. */
export const BLOCKLIST_ALARM = 'Block-listed person at a terminal';
export const DEFAULT_TRIGGERS = ['door_forced', 'door_held_open', 'tamper', 'duress', 'power_fail', 'device_offline', 'antipassback'];
export const DEFAULT_ISSUES = ['False alarm', 'Door left open, now closed', 'Door forced: checked, area secure', 'Tailgating', 'Unauthorised person', 'Equipment fault: reported to support', 'Power or network failure', 'Test or maintenance', 'Other (see notes)'];
export type AlarmStatus = 'new' | 'acknowledged' | 'resolved';
export interface Alarm {
  id: number; type: string; what: string; deviceId: string; deviceName: string; areaId?: string; personId?: string; personName?: string; reason?: string;
  /** When the first event came, and the latest; how many events it stands for. */ at: string; lastAt: string; count: number;
  status: AlarmStatus; acknowledgedBy?: string; acknowledgedAt?: string; resolvedBy?: string; resolvedAt?: string; issue?: string; notes?: string;
  /** For "terminal offline": when it came back by itself. The alarm still waits for someone to record what happened. */ clearedAt?: string;
}
export interface AlarmSettings { triggers: string[]; issues: string[] }
const tidy = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max);

export class AlarmService {
  private svc: AccessService;
  /** Set when licensing is on: whether a client's licence includes the e-map and alarm panel. */
  licensed?: (tenant: string) => boolean;
  constructor(svc: AccessService) { this.svc = svc; svc.subscribe((tenant, e) => { try { this.onEvent(tenant, e); } catch (err) { console.error('alarm error', err); } }); }

  settings(tenant: string): AlarmSettings {
    try { const v = JSON.parse(this.svc.store.getSetting(tenant, 'alarms.settings') ?? '{}'); return { triggers: Array.isArray(v.triggers) ? v.triggers.filter((t: string) => t in ALARM_EVENTS) : [...DEFAULT_TRIGGERS], issues: Array.isArray(v.issues) && v.issues.length ? v.issues : [...DEFAULT_ISSUES] }; }
    catch { return { triggers: [...DEFAULT_TRIGGERS], issues: [...DEFAULT_ISSUES] }; }
  }
  setSettings(tenant: string, input: any, actor = 'system'): AlarmSettings {
    const cur = this.settings(tenant), triggers = input?.triggers ?? cur.triggers, raw = input?.issues ?? cur.issues;
    if (!Array.isArray(triggers) || !triggers.every((t: unknown) => typeof t === 'string' && t in ALARM_EVENTS)) throw new HttpError(400, 'choose the events that raise an alarm from the list');
    if (!Array.isArray(raw) || !raw.every((x: unknown) => typeof x === 'string')) throw new HttpError(400, 'the issue list must be a list of short descriptions');
    const issues = [...new Map(raw.map((x: string) => tidy(x, 80)).filter(Boolean).map((x: string) => [x.toLowerCase(), x])).values()];
    if (!issues.length) throw new HttpError(400, 'the issue list needs at least one entry, so that an alarm can be closed');
    if (issues.length > 50) throw new HttpError(400, 'at most 50 issues: a guard has to find the right one quickly');
    const v = { triggers: [...new Set(triggers as string[])], issues };
    this.svc.store.setSetting(tenant, 'alarms.settings', JSON.stringify(v)); this.svc.store.audit(tenant, actor, 'alarms.settings', { triggers: v.triggers, issues: issues.length }); return v;
  }

  private onEvent(tenant: string, e: AccessEvent) {
    if (this.licensed && !this.licensed(tenant)) return;
    if (e.type === 'device_online') {                                  // the terminal came back: say so on the open alarm, and leave it for a person to close
      const a = this.svc.store.openAlarm(tenant, e.deviceId, 'device_offline') as Alarm | undefined;
      if (a && !a.clearedAt) { const next: Alarm = { ...a, clearedAt: e.time }; this.svc.store.updateAlarm(tenant, a.id, next); }
      return;
    }
    if (e.type !== 'blocklist' && !this.settings(tenant).triggers.includes(e.type)) return;   // someone on the block list is always an alarm
    const open = this.svc.store.openAlarm(tenant, e.deviceId, e.type) as Alarm | undefined;
    if (open && (e.type !== 'blocklist' || open.personId === e.userId)) { /* two different block-listed people are two alarms */ const next: Alarm = { ...open, count: open.count + 1, lastAt: e.time > open.lastAt ? e.time : open.lastAt, clearedAt: undefined }; this.svc.store.updateAlarm(tenant, open.id, next); return; }
    const dev = this.svc.store.listDevices(tenant).find(d => d.id === e.deviceId), p = e.userId ? this.svc.store.getPerson(tenant, e.userId) : undefined;
    this.svc.store.addAlarm(tenant, { type: e.type, what: ALARM_EVENTS[e.type] ?? BLOCKLIST_ALARM, deviceId: e.deviceId, deviceName: dev?.name ?? e.deviceId, areaId: e.areaId ?? dev?.areaId, personId: p?.id, personName: p ? `${p.firstName} ${p.lastName}`.trim() : undefined,
      reason: e.reason ? tidy(e.reason, 200) : undefined, at: e.time, lastAt: e.time, count: 1, status: 'new' } as Omit<Alarm, 'id'>);
  }

  /** Newest first. `devices` limits the list to those terminals (a user type limited to sites or areas). */
  list(tenant: string, f: { open?: boolean; from?: string; to?: string; devices?: Set<string> } = {}, limit = 300): Alarm[] {
    return (this.svc.store.listAlarms(tenant, f, f.devices ? 5000 : limit) as Alarm[]).filter(a => !f.devices || f.devices.has(a.deviceId)).slice(0, limit);
  }
  counts(tenant: string, devices?: Set<string>) { const open = this.list(tenant, { open: true, devices }, 5000); return { open: open.length, new: open.filter(a => a.status === 'new').length }; }
  private get(tenant: string, id: unknown, devices?: Set<string>): Alarm {
    const a = Number.isInteger(Number(id)) ? this.svc.store.getAlarm(tenant, Number(id)) as Alarm | undefined : undefined;
    if (!a || (devices && !devices.has(a.deviceId))) throw new HttpError(404, 'alarm not found'); return a;
  }
  /** "I have seen it and am dealing with it." */
  acknowledge(tenant: string, id: unknown, actor: string, devices?: Set<string>, now = Date.now()): Alarm {
    const a = this.get(tenant, id, devices);
    if (a.status === 'resolved') throw new HttpError(409, `this alarm was already closed by ${a.resolvedBy}`);
    if (a.status === 'acknowledged') throw new HttpError(409, `${a.acknowledgedBy} is already dealing with this alarm`);
    const next: Alarm = { ...a, status: 'acknowledged', acknowledgedBy: actor, acknowledgedAt: new Date(now).toISOString() };
    this.svc.store.updateAlarm(tenant, a.id, next); this.svc.store.audit(tenant, actor, 'alarm.acknowledge', { id: a.id, what: a.what, terminal: a.deviceName }); return next;
  }
  /** Close it, recording what it turned out to be. */
  resolve(tenant: string, id: unknown, input: any, actor: string, devices?: Set<string>, now = Date.now()): Alarm {
    const a = this.get(tenant, id, devices);
    if (a.status === 'resolved') throw new HttpError(409, `this alarm was already closed by ${a.resolvedBy}`);
    const issue = tidy(input?.issue, 80), notes = tidy(input?.notes, 1000), known = this.settings(tenant).issues.find(x => x.toLowerCase() === issue.toLowerCase());
    if (!known) throw new HttpError(400, 'choose the issue from the list');
    if (/^other\b/i.test(known) && !notes) throw new HttpError(400, 'describe what happened in the notes');
    const at = new Date(now).toISOString();
    const next: Alarm = { ...a, status: 'resolved', acknowledgedBy: a.acknowledgedBy ?? actor, acknowledgedAt: a.acknowledgedAt ?? at, resolvedBy: actor, resolvedAt: at, issue: known, notes: notes || undefined };
    this.svc.store.updateAlarm(tenant, a.id, next); this.svc.store.audit(tenant, actor, 'alarm.resolve', { id: a.id, what: a.what, terminal: a.deviceName, issue: known }); return next;
  }
}
