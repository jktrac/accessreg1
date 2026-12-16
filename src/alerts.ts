import { randomUUID } from 'node:crypto';
import type { AccessEvent } from './types.ts';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import { checkMailSettings, sendMail, EMAIL, type MailSettings, type MailOptions } from './mail.ts';

/** What can set off an email, with the wording shown on screen and the default message. Placeholders in {braces} are filled in. */
export const TRIGGERS: Record<string, { label: string; subject: string; body: string; filters: ('device' | 'area' | 'person')[] }> = {
  access_denied: { label: 'A known person is refused', filters: ['device', 'area', 'person'], subject: 'Access refused: {person} at {device}', body: '{person} was refused at {device}{area_text} on {time}.\nReason: {reason}' },
  unknown_credential: { label: 'An unknown card or face is refused', filters: ['device', 'area'], subject: 'Unknown person refused at {device}', body: 'Someone not on the system was refused at {device}{area_text} on {time}.\nDetail: {reason}' },
  person_arrived: { label: 'A person is granted access', filters: ['device', 'area', 'person'], subject: '{person} entered at {device}', body: '{person} was granted access at {device}{area_text} on {time}.' },
  door_alarm: { label: 'Door forced, held open, tamper or duress', filters: ['device', 'area'], subject: 'ALARM: {event} at {device}', body: '{event} was reported by {device}{area_text} on {time}.' },
  antipassback: { label: 'Anti-passback: someone enters twice without leaving (or leaves twice)', filters: ['device', 'area', 'person'], subject: 'Anti-passback: {person} at {device}', body: '{person} broke the anti-passback rule at {device}{area_text} on {time}.\n{reason}' },
  area_full: { label: 'An area reaches or goes over its occupancy limit', filters: ['area'], subject: 'Occupancy limit: {area}', body: '{reason}\nTime: {time}.' },
  device_offline: { label: 'A terminal goes offline', filters: ['device'], subject: 'Terminal offline: {device}', body: '{device} stopped answering on {time}.\nDetail: {reason}' },
  device_online: { label: 'A terminal comes back online', filters: ['device'], subject: 'Terminal back online: {device}', body: '{device} is answering again as of {time}.' },
  visitor_arrived: { label: 'A visitor checks in', filters: [], subject: 'Your visitor has arrived', body: '{reason} ({time}).' },
  visitor_overstay: { label: 'A visitor has not checked out in time', filters: [], subject: 'Visitor has not checked out', body: '{reason} ({time}).' },
};
const EVENT_NAMES: Record<string, string> = { door_forced: 'Door forced open', door_held_open: 'Door held open', tamper: 'Tamper', duress: 'Duress', power_fail: 'Power failure', antipassback: 'Anti-passback breach', area_full: 'Occupancy limit reached' };

export interface AlertRule {
  id: string; name: string; trigger: string; enabled: boolean;
  recipients: string[];
  /** Visitor triggers only: also email the visitor's host. */
  toHost?: boolean;
  deviceId?: string; areaId?: string; personId?: string;
  /** After an email, similar events (same rule, terminal and person) are not emailed again for this many minutes; the next email says how many were held back. */
  quietMinutes: number;
  subject?: string; body?: string;
}

const MAX_PER_HOUR = 100, FRESH_MS = 15 * 60_000, BACKOFF_MIN = [1, 5, 15, 60, 60];

export class AlertService {
  private svc: AccessService; private mailOpts: MailOptions;
  private last = new Map<string, { at: number; held: number }>();
  private online = new Map<string, { up: boolean; misses: number }>();
  private pumping = false; private capNoted = new Map<string, number>();
  constructor(svc: AccessService, mailOpts: MailOptions = {}) {
    this.svc = svc; this.mailOpts = mailOpts;
    svc.subscribe((tenant, e) => { try { this.onEvent(tenant, e); } catch (err) { console.error('alert error', err); } });
  }
  private get store() { return this.svc.store; }

  // ---- mail server settings (the password is write-only: it is stored encrypted and never returned)
  mailSettings(tenant: string): MailSettings | undefined {
    const raw = this.store.getSetting(tenant, 'email.settings'); if (!raw) return undefined;
    return { ...JSON.parse(raw), password: this.store.getSecretSetting(tenant, 'email.password') || undefined };
  }
  /** Send one message straight away (a sign-in code cannot wait in a queue). Throws when it cannot be sent. */
  async sendNow(tenant: string, to: string, subject: string, text: string) { const s = this.mailSettings(tenant); if (!s) throw new HttpError(409, 'no mail server is set up'); await sendMail(s, { to: [to], subject, text }, this.mailOpts); }
  publicMailSettings(tenant: string) { const s = this.mailSettings(tenant); if (!s) return { configured: false }; const { password, ...rest } = s; return { configured: true, ...rest, hasPassword: !!password }; }
  setMailSettings(tenant: string, input: any, actor = 'system') {
    const cur = this.mailSettings(tenant);
    let s: MailSettings;
    try { s = checkMailSettings({ ...input, password: input?.password ? input.password : input?.username ? cur?.password : undefined }); } catch (e: any) { throw new HttpError(400, e.message); }
    const { password, ...rest } = s;
    this.store.setSetting(tenant, 'email.settings', JSON.stringify(rest));
    this.store.setSecretSetting(tenant, 'email.password', password ?? '');
    this.store.audit(tenant, actor, 'email.settings', { host: s.host, port: s.port, security: s.security, username: s.username, fromAddress: s.fromAddress, passwordChanged: !!input?.password });
    return this.publicMailSettings(tenant);
  }
  /** Send a test message now and report exactly what the mail server said. */
  async testMail(tenant: string, to: string, actor = 'system') {
    const s = this.mailSettings(tenant); if (!s) throw new HttpError(409, 'save the mail server settings first');
    if (typeof to !== 'string' || !EMAIL.test(to.trim())) throw new HttpError(400, 'enter the email address to send the test to');
    try { await sendMail(s, { to: [to.trim()], subject: 'Test message from Access Register', text: 'This is a test message. If you are reading it, the mail settings work.' }, this.mailOpts); }
    catch (e: any) { this.store.audit(tenant, actor, 'email.test_failed', { to: to.trim() }); throw new HttpError(502, 'Test failed: ' + e.message); }
    this.store.audit(tenant, actor, 'email.test_sent', { to: to.trim() });
    return { ok: true };
  }

  // ---- rules
  rules(tenant: string): AlertRule[] { const raw = this.store.getSetting(tenant, 'alert.rules'); return raw ? JSON.parse(raw) : []; }
  saveRule(tenant: string, input: any, actor = 'system'): AlertRule {
    const t = TRIGGERS[input?.trigger]; if (!t) throw new HttpError(400, 'choose what should set off the email');
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80) throw new HttpError(400, 'give the alert a name (up to 80 characters)');
    const recipients = [...new Set((Array.isArray(input.recipients) ? input.recipients : String(input.recipients ?? '').split(/[,;\s]+/)).map((x: unknown) => String(x).trim()).filter(Boolean))] as string[];
    const bad = recipients.find(a => !EMAIL.test(a)); if (bad) throw new HttpError(400, `"${bad}" is not an email address`);
    if (recipients.length > 20) throw new HttpError(400, 'at most 20 recipients per alert');
    const toHost = !!input.toHost && input.trigger.startsWith('visitor_');
    if (!recipients.length && !toHost) throw new HttpError(400, 'add at least one recipient');
    const quiet = input.quietMinutes ?? 10; if (!Number.isInteger(quiet) || quiet < 0 || quiet > 1440) throw new HttpError(400, 'the quiet period is 0 to 1440 minutes');
    const pick = (k: 'deviceId' | 'areaId' | 'personId', f: 'device' | 'area' | 'person') => t.filters.includes(f) && typeof input[k] === 'string' && input[k] ? input[k] : undefined;
    const rule: AlertRule = { id: typeof input.id === 'string' && input.id ? input.id : randomUUID(), name: input.name.trim(), trigger: input.trigger, enabled: input.enabled !== false, recipients, toHost: toHost || undefined,
      deviceId: pick('deviceId', 'device'), areaId: pick('areaId', 'area'), personId: pick('personId', 'person'), quietMinutes: quiet };
    if (rule.deviceId && !this.store.listDevices(tenant).some(d => d.id === rule.deviceId)) throw new HttpError(400, 'that terminal does not exist');
    if (rule.personId && !this.store.getPerson(tenant, rule.personId)) throw new HttpError(400, 'that person does not exist');
    for (const k of ['subject', 'body'] as const) { const v = input[k]; if (v === undefined || v === null || v === '') continue; if (typeof v !== 'string' || v.length > (k === 'subject' ? 200 : 2000)) throw new HttpError(400, `the ${k} is too long`); rule[k] = v; }
    const all = this.rules(tenant).filter(r => r.id !== rule.id); if (all.length >= 50) throw new HttpError(400, 'at most 50 alerts');
    this.store.setSetting(tenant, 'alert.rules', JSON.stringify([...all, rule]));
    this.store.audit(tenant, actor, 'alert.save', { id: rule.id, name: rule.name, trigger: rule.trigger, enabled: rule.enabled, recipients: rule.recipients.length });
    return rule;
  }
  deleteRule(tenant: string, id: string, actor = 'system') {
    const all = this.rules(tenant); if (!all.some(r => r.id === id)) throw new HttpError(404, 'alert not found');
    this.store.setSetting(tenant, 'alert.rules', JSON.stringify(all.filter(r => r.id !== id)));
    this.store.audit(tenant, actor, 'alert.delete', { id });
  }

  // ---- turning events into queued emails
  private triggerOf(e: AccessEvent): string | undefined {
    if (e.type === 'access_denied') return e.userId ? 'access_denied' : 'unknown_credential';
    if (e.type === 'access_granted') return 'person_arrived';
    if (['door_forced', 'door_held_open', 'tamper', 'duress', 'power_fail'].includes(e.type)) return 'door_alarm';
    if (e.type === 'device_offline' || e.type === 'device_online' || e.type === 'antipassback' || e.type === 'area_full') return e.type;
    return undefined;
  }
  private localTime(tenant: string, iso: string): string {
    let off = 120; try { const r = this.store.getSetting(tenant, 'tna.rules'); if (r) off = JSON.parse(r).tzOffsetMinutes ?? 120; } catch { /* default */ }
    return new Date(Date.parse(iso) + off * 60_000).toISOString().slice(0, 16).replace('T', ' ');
  }
  private onEvent(tenant: string, e: AccessEvent, now = Date.now()) {
    const trigger = this.triggerOf(e); if (!trigger) return;
    if (Math.abs(now - Date.parse(e.time)) > FRESH_MS) return; // old records being caught up from a terminal's log are not news
    const rules = this.rules(tenant).filter(r => r.enabled && r.trigger === trigger && (!r.deviceId || r.deviceId === e.deviceId) && (!r.areaId || r.areaId === e.areaId) && (!r.personId || r.personId === e.userId));
    if (!rules.length) return;
    const dev = this.store.listDevices(tenant).find(d => d.id === e.deviceId), p = e.userId ? this.store.getPerson(tenant, e.userId) : undefined;
    const values: Record<string, string> = {
      person: p ? `${p.firstName} ${p.lastName}`.trim() : e.userId ? 'someone no longer on the system' : 'an unknown person', device: dev?.name ?? e.deviceId, area: e.areaId ?? '', area_text: e.areaId ? ` (${e.areaId})` : '',
      time: this.localTime(tenant, e.time), reason: (e.reason ?? '') + (e.cardNumber ? ` (card ending ${e.cardNumber.slice(-4)})` : '') || 'none given', event: EVENT_NAMES[e.type] ?? e.type.replace(/_/g, ' '),
    };
    for (const r of rules) this.raise(tenant, r, values, `${e.deviceId}|${e.userId ?? ''}`, r.recipients, now);
  }
  /** Called by the visitor module. */
  visitorNotice(tenant: string, n: { kind: string; toEmail?: string; message: string }, now = Date.now()) {
    const trigger = n.kind === 'arrived' ? 'visitor_arrived' : n.kind === 'overstay' ? 'visitor_overstay' : undefined; if (!trigger) return;
    for (const r of this.rules(tenant).filter(x => x.enabled && x.trigger === trigger)) {
      const to = [...new Set([...r.recipients, ...(r.toHost && n.toEmail && EMAIL.test(n.toEmail) ? [n.toEmail] : [])])];
      if (to.length) this.raise(tenant, { ...r, quietMinutes: 0 }, { reason: n.message, time: this.localTime(tenant, new Date(now).toISOString()), person: '', device: '', area: '', area_text: '', event: '' }, n.message, to, now);
    }
  }
  /** Set when licensing is on: alerts stop for a client whose licence no longer includes them. */
  licensed?: (tenant: string) => boolean;
  private raise(tenant: string, r: AlertRule, values: Record<string, string>, key: string, to: string[], now: number) {
    if (this.licensed && !this.licensed(tenant)) return;
    const k = `${tenant}|${r.id}|${key}`, prev = this.last.get(k);
    if (prev && r.quietMinutes > 0 && now - prev.at < r.quietMinutes * 60_000) { prev.held++; return; }
    const hourAgo = new Date(now - 3_600_000).toISOString();
    if (this.store.emailsSince(tenant, hourAgo) >= MAX_PER_HOUR) { // a flood (a faulty reader, say) must not bury the mailbox or get the sender blocked
      if ((this.capNoted.get(tenant) ?? 0) < now - 3_600_000) { this.capNoted.set(tenant, now); this.store.audit(tenant, 'system', 'alert.hourly_limit', { limit: MAX_PER_HOUR }); }
      return;
    }
    const fill = (t: string) => t.replace(/\{(\w+)\}/g, (m, name) => name in values ? values[name] : m);
    const def = TRIGGERS[r.trigger];
    let text = fill(r.body ?? def.body);
    if (prev?.held) text += `\n\n${prev.held} similar event${prev.held > 1 ? 's were' : ' was'} not emailed during the quiet period before this one.`;
    text += `\n\n--\nSent by the alert "${r.name}". To change or stop these emails, an admin can edit the alert under Settings.`;
    this.last.set(k, { at: now, held: 0 });
    this.store.queueEmail(tenant, { to, subject: fill(r.subject ?? def.subject), text, rule: r.name, at: new Date(now).toISOString() }, now);
  }

  // ---- delivery
  /** Send what is waiting. Failures are retried after 1, 5, 15 and 60 minutes, then given up and shown in the log. */
  async pump(now = Date.now()): Promise<{ sent: number; failed: number }> {
    if (this.pumping) return { sent: 0, failed: 0 };
    this.pumping = true; let sent = 0, failed = 0;
    try {
      for (const row of this.store.dueEmails(now)) {
        const s = this.mailSettings(row.tenant);
        try {
          if (!s) throw new Error('no mail server is set up');
          await sendMail(s, { to: row.msg.to, subject: row.msg.subject, text: row.msg.text, attachments: row.msg.attachments }, this.mailOpts);
          this.store.emailSent(row.id, now); sent++;
        } catch (e: any) { this.store.emailFailed(row.id, String(e?.message ?? e), now + BACKOFF_MIN[Math.min(row.attempts, BACKOFF_MIN.length - 1)] * 60_000); failed++; }
      }
    } finally { this.pumping = false; }
    return { sent, failed };
  }

  /**
   * Notice terminals going offline or coming back, and record it as an event (so it shows in the Events log and can set off an alert).
   * A terminal must miss two checks in a row before it is called offline, so one slow answer raises nothing.
   */
  async checkDevices(now = Date.now()): Promise<void> {
    for (const tenant of this.store.tenants()) {
      let statuses; try { statuses = await this.svc.deviceStatuses(tenant, { fresh: true }); } catch { continue; } // a real answer, not the last known one
      for (const d of statuses) {
        const key = `${tenant}/${d.id}`, st = this.online.get(key);
        if (!st) { this.online.set(key, { up: d.online, misses: d.online ? 0 : 2 }); continue; } // first sight: a baseline, not news
        if (d.online) { if (!st.up) this.note(tenant, d.id, 'device_online', undefined, now); st.up = true; st.misses = 0; }
        else { st.misses++; if (st.up && st.misses >= 2) { st.up = false; this.note(tenant, d.id, 'device_offline', d.error, now); } }
      }
    }
  }
  private note(tenant: string, deviceId: string, type: 'device_offline' | 'device_online', reason: string | undefined, now: number) {
    this.svc.ingestEvent(tenant, { deviceId, deviceEventId: `monitor-${type}-${now}`, time: new Date(now).toISOString(), type, reason });
  }
}
