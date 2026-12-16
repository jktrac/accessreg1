// Visitor pre-registration. A visitor who has been booked gets a link. On their own phone or computer, before they
// arrive, they fill in what the site still needs (a mobile number, their company, a vehicle registration), read and
// accept the site's terms and conditions, and read and confirm the induction. Reception then sees who is ready.
// What is asked, whether the terms and the induction are shown, their wording, and whether check-in must wait for
// it, are all the client's own settings.
//
// The link is the only key: it is signed, it names one visit, and it stops working when the visit is over or
// cancelled. It shows the visitor nothing but their own first name, the host, the time and the site's texts.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { Visit } from './visits.ts';

export type Ask = 'no' | 'optional' | 'required';
export interface PreRegSettings {
  enabled: boolean; /** Email the link to the visitor when a visit is booked. */ emailLink: boolean; /** Reception cannot check a visitor in until they have pre-registered. */ required: boolean;
  phone: Ask; company: Ask; vehicle: Ask;
  terms: { enabled: boolean; title: string; text: string }; induction: { enabled: boolean; title: string; text: string; /** A page or video to open as part of the induction. */ url: string };
}
const ASK = ['no', 'optional', 'required'], tidy = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim().slice(0, max);
const DEFAULTS: PreRegSettings = { enabled: false, emailLink: true, required: false, phone: 'required', company: 'optional', vehicle: 'no',
  terms: { enabled: false, title: 'Terms and conditions of entry', text: '' }, induction: { enabled: false, title: 'Site induction', text: '', url: '' } };

export class PreRegService {
  private svc: AccessService; private key: string;
  /** The address people reach this system on, for links in emails. Absent: no email can carry a link. */ baseUrl?: string;
  /** Send an email. Absent: links are only shown to reception to pass on. */ mail?: (tenant: string, to: string, subject: string, text: string) => Promise<void>;
  constructor(svc: AccessService, secretKey: string) { this.svc = svc; this.key = secretKey; }

  settings(tenant: string): PreRegSettings {
    let v: any = {}; try { v = JSON.parse(this.svc.store.getSetting(tenant, 'prereg.settings') ?? '{}'); } catch { /* the defaults */ }
    return { ...DEFAULTS, ...v, terms: { ...DEFAULTS.terms, ...(v.terms ?? {}) }, induction: { ...DEFAULTS.induction, ...(v.induction ?? {}) } };
  }
  setSettings(tenant: string, input: any, actor = 'system'): PreRegSettings {
    const cur = this.settings(tenant), flag = (v: unknown, d: boolean) => (v === undefined ? d : v === true), ask = (v: unknown, d: Ask, what: string): Ask => { if (v === undefined) return d; if (!ASK.includes(v as string)) throw new HttpError(400, `${what}: choose not asked, optional or required`); return v as Ask; };
    const url = input?.induction?.url === undefined ? cur.induction.url : tidy(input.induction.url, 500);
    if (url && !/^https:\/\/[^\s]+$/i.test(url)) throw new HttpError(400, 'the induction link must start with https://');
    const next: PreRegSettings = { enabled: flag(input?.enabled, cur.enabled), emailLink: flag(input?.emailLink, cur.emailLink), required: flag(input?.required, cur.required),
      phone: ask(input?.phone, cur.phone, 'mobile number'), company: ask(input?.company, cur.company, 'company'), vehicle: ask(input?.vehicle, cur.vehicle, 'vehicle registration'),
      terms: { enabled: flag(input?.terms?.enabled, cur.terms.enabled), title: tidy(input?.terms?.title ?? cur.terms.title, 100) || DEFAULTS.terms.title, text: tidy(input?.terms?.text ?? cur.terms.text, 20000) },
      induction: { enabled: flag(input?.induction?.enabled, cur.induction.enabled), title: tidy(input?.induction?.title ?? cur.induction.title, 100) || DEFAULTS.induction.title, text: tidy(input?.induction?.text ?? cur.induction.text, 20000), url } };
    if (next.terms.enabled && !next.terms.text) throw new HttpError(400, 'type the terms and conditions before switching them on');
    if (next.induction.enabled && !next.induction.text && !next.induction.url) throw new HttpError(400, 'type the induction, or give a link to it, before switching it on');
    this.svc.store.setSetting(tenant, 'prereg.settings', JSON.stringify(next));
    this.svc.store.audit(tenant, actor, 'prereg.settings', { enabled: next.enabled, required: next.required, terms: next.terms.enabled, induction: next.induction.enabled }); return next;
  }

  // ---- the link
  private sign(tenant: string, visitId: string) { return createHmac('sha256', this.key).update(`prereg:${tenant}:${visitId}`).digest('base64url').slice(0, 32); }
  token(tenant: string, visitId: string) { return `${Buffer.from(tenant).toString('base64url')}.${visitId}.${this.sign(tenant, visitId)}`; }
  /** The part of the address after the site's own: reception can copy it, an email carries it whole. */
  path(tenant: string, visitId: string) { return `/prereg#${this.token(tenant, visitId)}`; }
  private open(token: string): { tenant: string; visit: Visit } {
    const gone = () => new HttpError(404, 'This link is not valid. Ask the person you are visiting for a new one.');
    const [t64, visitId, sig] = String(token ?? '').split('.'); if (!t64 || !visitId || !sig) throw gone();
    let tenant = ''; try { tenant = Buffer.from(t64, 'base64url').toString(); } catch { throw gone(); }
    const want = Buffer.from(this.sign(tenant, visitId)), got = Buffer.from(sig); if (want.length !== got.length || !timingSafeEqual(want, got)) throw gone();
    const visit = this.svc.store.getVisit(tenant, visitId) as Visit | undefined; if (!visit) throw gone();
    return { tenant, visit };
  }
  /** What the visitor's page shows. Nothing about anyone else. */
  view(token: string, now = Date.now()) {
    const { tenant, visit } = this.open(token), s = this.settings(tenant), p = visit.personId ? this.svc.store.getPerson(tenant, visit.personId) : undefined;
    if (!s.enabled) throw new HttpError(409, 'Pre-registration is not in use here. There is nothing more to do before you arrive.');
    const state = visit.status === 'cancelled' ? 'cancelled' : visit.status !== 'invited' || now > Date.parse(visit.expectedTo) ? 'over' : visit.prereg ? 'done' : 'open';
    return { state, firstName: p?.firstName ?? visit.visitorName.split(' ')[0], host: visit.hostName, purpose: visit.purpose, from: visit.expectedFrom, to: visit.expectedTo,
      ask: { phone: s.phone, company: s.company, vehicle: s.vehicle }, have: { phone: p?.phone ?? '', company: p?.company ?? visit.company ?? '', vehicle: visit.prereg?.vehicle ?? '' },
      terms: s.terms.enabled ? { title: s.terms.title, text: s.terms.text } : null, induction: s.induction.enabled ? { title: s.induction.title, text: s.induction.text, url: s.induction.url } : null, doneAt: visit.prereg?.at };
  }
  /** The visitor sends in their details and confirmations. */
  submit(token: string, input: any, now = Date.now()) {
    const { tenant, visit } = this.open(token), s = this.settings(tenant);
    if (!s.enabled) throw new HttpError(409, 'Pre-registration is not in use here.');
    if (visit.status !== 'invited' || now > Date.parse(visit.expectedTo)) throw new HttpError(409, visit.status === 'cancelled' ? 'This visit has been cancelled.' : 'This visit is over, so there is nothing to register for.');
    const p = visit.personId ? this.svc.store.getPerson(tenant, visit.personId) : undefined; if (!p) throw new HttpError(409, 'This visit is no longer on file.');
    const field = (key: 'phone' | 'company' | 'vehicle', label: string, max: number, ok?: RegExp) => { const v = tidy(input?.[key], max); if (s[key] === 'no') return undefined; if (!v) { if (s[key] === 'required') throw new HttpError(400, `Please give your ${label}.`); return undefined; } if (ok && !ok.test(v)) throw new HttpError(400, `That ${label} does not look right.`); return v; };
    const phone = field('phone', 'mobile number', 30, /^\+?[\d\s()-]{7,}$/), company = field('company', 'company', 120), vehicle = field('vehicle', 'vehicle registration', 20);
    if (s.terms.enabled && input?.acceptTerms !== true) throw new HttpError(400, `Please read and accept: ${s.terms.title}.`);
    if (s.induction.enabled && input?.acceptInduction !== true) throw new HttpError(400, `Please read and confirm: ${s.induction.title}.`);
    const at = new Date(now).toISOString();
    this.svc.store.savePerson({ ...p, phone: phone ?? p.phone, company: company ?? p.company });
    this.svc.store.saveVisit(tenant, { ...visit, company: company ?? visit.company, prereg: { at, termsAt: s.terms.enabled ? at : undefined, inductionAt: s.induction.enabled ? at : undefined, vehicle } } as any);
    this.svc.store.audit(tenant, 'visitor', 'prereg.done', { visit: visit.id, terms: s.terms.enabled, induction: s.induction.enabled });   // that they accepted, and when: the proof the site may need later
    return { ok: true, at };
  }

  /** Why reception cannot check this visitor in yet, when pre-registration is required. */
  blocks(tenant: string, visit: Visit): string | undefined { const s = this.settings(tenant); return s.enabled && s.required && !visit.prereg ? `${visit.visitorName} has not pre-registered yet. Send them the link, or let them do it on their phone now.` : undefined; }
  /** A visit was booked: email the visitor their link. */
  async invited(tenant: string, visit: Visit, email?: string): Promise<'sent' | 'no email address' | 'no address for links' | 'off' | 'failed'> {
    const s = this.settings(tenant); if (!s.enabled || !s.emailLink) return 'off'; if (!email) return 'no email address'; if (!this.baseUrl || !this.mail) return 'no address for links';
    const steps = [s.phone !== 'no' || s.company !== 'no' || s.vehicle !== 'no' ? 'check your details' : '', s.terms.enabled ? `accept the ${s.terms.title.toLowerCase()}` : '', s.induction.enabled ? `complete the ${s.induction.title.toLowerCase()}` : ''].filter(Boolean);
    try { await this.mail(tenant, email, `Your visit to ${visit.hostName}: please register before you arrive`, `${visit.hostName} is expecting you on ${visit.expectedFrom.slice(0, 10)}.\n\nBefore you arrive, please ${steps.join(', ') || 'confirm your visit'}:\n${this.baseUrl}${this.path(tenant, visit.id)}\n\n${s.required ? 'You cannot be checked in at reception until this is done.' : 'It makes check-in at reception quicker.'}`); return 'sent'; } catch { return 'failed'; }
  }
}
