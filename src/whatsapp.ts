// WhatsApp notices to hosts, through Meta's WhatsApp Business Platform (Cloud API).
//
// WhatsApp only lets a business start a conversation with a message template that Meta approved beforehand, so each
// notice is a template with the changing parts (the visitor's name, the time, the door) filled in. The templates are
// listed below with the exact wording to register in WhatsApp Manager.
//
// Who sends: an account's own WhatsApp sender if it set one up; otherwise the supplier's (the platform tenant's), so one
// business number serves every client. Meta bills the owner of the sender per delivered message.
// Who receives: a host who agreed to it (a tick on their record) and has a mobile number.
import type { Store } from './store.ts';
import { HttpError } from './service.ts';
import type { Person } from './types.ts';

export type WaKind = 'arrived' | 'left' | 'overstay' | 'door' | 'test';
/** The templates to create in WhatsApp Manager (category Utility). Names can be changed per sender; the number of {{n}} parts cannot. */
export const WA_TEMPLATES: Record<WaKind, { name: string; params: string[]; text: string }> = {
  arrived: { name: 'visitor_arrived', params: ['visitor', 'time'], text: 'Access Register: your visitor {{1}} has arrived and checked in at {{2}}. Please meet them at reception.' },
  left: { name: 'visitor_left', params: ['visitor', 'time'], text: 'Access Register: your visitor {{1}} checked out at {{2}}. No reply is needed.' },
  overstay: { name: 'visitor_overstay', params: ['visitor'], text: 'Access Register: your visitor {{1}} has not checked out by the end of the booked visit. Please check with reception.' },
  door: { name: 'visitor_door', params: ['visitor', 'what happened', 'time'], text: 'Access Register: movement by your visitor {{1}}. They {{2}} at {{3}}. No reply is needed.' },
  test: { name: 'access_register_test', params: ['account'], text: 'Access Register: this is a test message for the account {{1}}. WhatsApp notices are working.' },
};
export interface WaSender { phoneNumberId: string; token: string; apiVersion: string; language: string; /** Put in front of a number written the local way (082…): 27 for South Africa. */ countryCode: string; templates: Record<string, string> }
export interface WaSettings { enabled: boolean; /** Also send a message at every door the visitor enters or leaves by. Off by default: each one is charged. */ doors: boolean }
export type WaPoster = (url: string, token: string, body: unknown) => Promise<{ status: number; json: any }>;

const MAX_PER_HOUR = 200, BACKOFF_MIN = [1, 5, 15, 60, 60];
const post: WaPoster = async (url, token, body) => {
  const r = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
/** A template part may not hold line breaks, tabs or runs of spaces. */
const part = (v: string) => String(v ?? '').replace(/[\s\u0000-\u001f]+/g, ' ').trim().slice(0, 200) || '-';
const fill = (kind: WaKind, params: string[]) => WA_TEMPLATES[kind].text.replace(/\{\{(\d)\}\}/g, (_m, n) => params[Number(n) - 1] ?? '');

/** A number as WhatsApp wants it: digits only, with the country code. "082 555 0101" becomes "27825550101" for country code 27. */
export function waNumber(raw: string | undefined, countryCode: string): string | undefined {
  let s = String(raw ?? '').trim(); if (!s) return undefined;
  const plus = s.startsWith('+'); s = s.replace(/\D/g, '');
  if (!plus && s.startsWith('00')) s = s.slice(2); else if (!plus && s.startsWith('0')) s = countryCode + s.slice(1);
  return /^[1-9]\d{7,14}$/.test(s) ? s : undefined;
}

export class WhatsAppService {
  private store: Store; private platformTenant?: string; private post: WaPoster; private pumping = false;
  /** Set when licensing is on: whether a client's licence includes WhatsApp notices. */
  licensed?: (tenant: string) => boolean;
  constructor(store: Store, opts: { platformTenant?: string; post?: WaPoster } = {}) { this.store = store; this.platformTenant = opts.platformTenant?.trim() || undefined; this.post = opts.post ?? post; }

  // ---- the sender: Meta's phone number ID and access token
  sender(owner: string): WaSender | undefined {
    const raw = this.store.getSetting(owner, 'whatsapp.sender'); if (!raw) return undefined;
    try { return { ...JSON.parse(raw), token: this.store.getSecretSetting(owner, 'whatsapp.token') ?? '' }; } catch { return undefined; }
  }
  /** What may be shown on a screen: everything but the token. */
  shown(owner: string) { const s = this.sender(owner); return s && { phoneNumberId: s.phoneNumberId, apiVersion: s.apiVersion, language: s.language, countryCode: s.countryCode, templates: s.templates, hasToken: !!s.token }; }
  setSender(owner: string, input: any, actor = 'system') {
    const old = this.sender(owner), id = String(input?.phoneNumberId ?? '').trim(), token = String(input?.token ?? '').trim() || old?.token || '';
    if (!/^\d{5,25}$/.test(id)) throw new HttpError(400, 'the phone number ID is the long number from WhatsApp Manager (API Setup), digits only: not the phone number itself');
    if (token.length < 20 || /\s/.test(token)) throw new HttpError(400, 'paste the access token from Meta (a system user token that does not expire)');
    const apiVersion = String(input.apiVersion ?? old?.apiVersion ?? 'v25.0').trim(), language = String(input.language ?? old?.language ?? 'en').trim(), countryCode = String(input.countryCode ?? old?.countryCode ?? '27').replace(/^\+/, '').trim();
    if (!/^v\d{1,3}\.\d{1,2}$/.test(apiVersion)) throw new HttpError(400, 'the API version looks like v25.0');
    if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(language)) throw new HttpError(400, 'the template language is a code such as en, en_US or af');
    if (!/^[1-9]\d{0,3}$/.test(countryCode)) throw new HttpError(400, 'the country code is 1 to 4 digits, such as 27');
    const templates: Record<string, string> = {};
    for (const k of Object.keys(WA_TEMPLATES)) { const n = String(input.templates?.[k] ?? old?.templates?.[k] ?? WA_TEMPLATES[k as WaKind].name).trim(); if (!/^[a-z0-9_]{1,512}$/.test(n)) throw new HttpError(400, `template names use small letters, digits and underscores (${k})`); templates[k] = n; }
    this.store.setSetting(owner, 'whatsapp.sender', JSON.stringify({ phoneNumberId: id, apiVersion, language, countryCode, templates }));
    this.store.setSecretSetting(owner, 'whatsapp.token', token);
    this.store.audit(owner, actor, 'whatsapp.sender', { phoneNumberId: id, apiVersion, language, countryCode });   // never the token
    return this.shown(owner)!;
  }
  removeSender(owner: string, actor = 'system') { this.store.deleteSetting(owner, 'whatsapp.sender'); this.store.deleteSetting(owner, 'whatsapp.token'); this.store.audit(owner, actor, 'whatsapp.sender_removed', {}); }
  /** Whose sender an account's messages go out through. */
  senderFor(tenant: string): { sender: WaSender; via: 'own' | 'supplier' } | undefined {
    const own = this.sender(tenant); if (own?.token) return { sender: own, via: 'own' };
    const sup = this.platformTenant && this.platformTenant !== tenant ? this.sender(this.platformTenant) : undefined;
    return sup?.token ? { sender: sup, via: 'supplier' } : undefined;
  }

  // ---- the account's own switches
  settings(tenant: string): WaSettings { try { const v = JSON.parse(this.store.getSetting(tenant, 'whatsapp.settings') ?? '{}'); return { enabled: v.enabled === true, doors: v.doors === true }; } catch { return { enabled: false, doors: false }; } }
  setSettings(tenant: string, input: any, actor = 'system'): WaSettings {
    if (typeof input?.enabled !== 'boolean' || typeof input?.doors !== 'boolean') throw new HttpError(400, 'enabled and doors must each be true or false');
    if (input.enabled && !this.senderFor(tenant)) throw new HttpError(409, 'There is no WhatsApp sender yet. Set one up first.');
    const v = { enabled: input.enabled, doors: input.doors }; this.store.setSetting(tenant, 'whatsapp.settings', JSON.stringify(v)); this.store.audit(tenant, actor, 'whatsapp.settings', v); return v;
  }
  /** Why nothing would be sent for this account right now, or undefined when all is in place. */
  notReady(tenant: string): string | undefined {
    if (this.licensed && !this.licensed(tenant)) return 'WhatsApp notices are not part of this licence';
    if (!this.settings(tenant).enabled) return 'WhatsApp notices are switched off';
    return this.senderFor(tenant) ? undefined : 'no WhatsApp sender is set up';
  }
  /** The number a person is reached at on WhatsApp: the WhatsApp contact on their record if it is a number, otherwise their mobile number. */
  numberOf(p: Person, countryCode: string): string | undefined {
    return waNumber(p.messaging?.find(m => m.app === 'whatsapp')?.handle, countryCode) ?? waNumber(p.phone, countryCode);
  }

  // ---- sending
  private queue(tenant: string, kind: WaKind, to: string, params: string[], now: number): string {
    const from = this.senderFor(tenant)!, clean = params.map(part);
    if (this.store.waSince(tenant, new Date(now - 3_600_000).toISOString()) >= MAX_PER_HOUR) return 'not sent: the hourly WhatsApp limit was reached';
    this.store.queueWa(tenant, { kind, to, toShown: '…' + to.slice(-4), params: clean, preview: fill(kind, clean), via: from.via, at: new Date(now).toISOString() }, now);
    return `queued for …${to.slice(-4)}`;
  }
  /**
   * Tell a host about their visitor. Returns what happened, for the record of notices, or undefined when WhatsApp is not in use for this account.
   * Door movements go only if the account ticked them: each message is charged.
   */
  hostNotice(tenant: string, host: Person, kind: Exclude<WaKind, 'test'>, params: string[], now = Date.now()): string | undefined {
    if (this.notReady(tenant)) return undefined;
    if (kind === 'door' && !this.settings(tenant).doors) return undefined;
    if (!host.whatsappOptIn) return 'not sent: the host has not agreed to WhatsApp notices';
    const to = this.numberOf(host, this.senderFor(tenant)!.sender.countryCode);
    if (!to) return 'not sent: the host has no usable mobile number';
    return this.queue(tenant, kind, to, params, now);
  }
  /** Send the test template to a number, to prove the sender works. */
  test(tenant: string, to: unknown, actor = 'system', now = Date.now()): string {
    const from = this.senderFor(tenant); if (!from) throw new HttpError(409, 'There is no WhatsApp sender yet. Set one up first.');
    if (this.licensed && !this.licensed(tenant)) throw new HttpError(403, 'WhatsApp notices are not part of this licence.');
    const n = waNumber(String(to ?? ''), from.sender.countryCode); if (!n) throw new HttpError(400, 'enter a mobile number, with or without the country code');
    const r = this.queue(tenant, 'test', n, [tenant], now); this.store.audit(tenant, actor, 'whatsapp.test', { to: '…' + n.slice(-4) });
    if (r.startsWith('not sent')) throw new HttpError(429, r); return r;
  }
  /** Send what is waiting. A refusal from Meta that a retry cannot change (a bad template, a wrong number) is given up on at once. */
  async pump(now = Date.now()): Promise<{ sent: number; failed: number }> {
    if (this.pumping) return { sent: 0, failed: 0 };
    this.pumping = true; let sent = 0, failed = 0;
    try {
      for (const row of this.store.dueWa(now)) {
        const from = this.senderFor(row.tenant), later = now + BACKOFF_MIN[Math.min(row.attempts, BACKOFF_MIN.length - 1)] * 60_000;
        if (!from) { this.store.waFailed(row.id, 'no WhatsApp sender is set up', later); failed++; continue; }
        const s = from.sender, m = row.msg;
        try {
          const r = await this.post(`https://graph.facebook.com/${s.apiVersion}/${s.phoneNumberId}/messages`, s.token, { messaging_product: 'whatsapp', recipient_type: 'individual', to: m.to, type: 'template',
            template: { name: s.templates[m.kind] ?? WA_TEMPLATES[m.kind as WaKind].name, language: { code: s.language }, components: [{ type: 'body', parameters: m.params.map((text: string) => ({ type: 'text', text })) }] } });
          const id = r.json?.messages?.[0]?.id;
          if (r.status >= 200 && r.status < 300 && id) { this.store.waSent(row.id, String(id), now); sent++; continue; }
          const e = r.json?.error, why = `${e?.error_data?.details ?? e?.message ?? 'refused'}${e?.code ? ` (code ${e.code})` : ''} [HTTP ${r.status}]`;
          this.store.waFailed(row.id, why, later, r.status >= 400 && r.status < 500 && r.status !== 429 && r.status !== 408); failed++;
        } catch (e: any) { this.store.waFailed(row.id, e?.name === 'TimeoutError' ? 'no answer from WhatsApp in time' : e?.message === 'fetch failed' ? `could not reach WhatsApp (graph.facebook.com)${e?.cause?.code ? ': ' + e.cause.code : ''}` : String(e?.message ?? e), later); failed++; }
      }
    } finally { this.pumping = false; }
    return { sent, failed };
  }
  log(tenant: string) { return this.store.waLog(tenant); }
  /** Messages an account sent through the supplier's sender since the first of this month: what the supplier is charged for. */
  billedThisMonth(tenant: string, now = Date.now()) { const d = new Date(now); return this.store.waSince(tenant, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString(), 'supplier'); }
}
