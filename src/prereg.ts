// Visitor pre-registration. A visitor who has been booked gets a link. On their own phone or computer, before they
// arrive, they fill in what the site still needs (a mobile number, their company, a vehicle registration), read and
// accept the site's terms and conditions, and read and confirm the induction. Reception then sees who is ready.
// What is asked, whether the terms and the induction are shown, their wording, and whether check-in must wait for
// it, are all the client's own settings.
//
// The link is the only key: it is signed, it names one visit, and it stops working when the visit is over or
// cancelled. It shows the visitor nothing but their own first name, the host, the time and the site's texts.
import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { qrSvg } from './qr.ts';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { Visit } from './visits.ts';

export type Ask = 'no' | 'optional' | 'required';
export interface PreRegSettings {
  enabled: boolean; /** Email the link to the visitor when a visit is booked. */ emailLink: boolean; /** Reception cannot check a visitor in until they have pre-registered. */ required: boolean;
  phone: Ask; company: Ask; vehicle: Ask;
  terms: { enabled: boolean; title: string; text: string };
  induction: { enabled: boolean; title: string; /** An opening paragraph. */ text: string; /** The induction itself, part by part. */ sections: { heading: string; text: string }[]; /** A page or video to open as part of the induction. */ url: string;
    /** Questions the visitor must answer, each with its choices and which one is right. */ questions: { q: string; options: string[]; correct: number }[]; /** How many must be right. 0: all of them. */ passMark: number;
    /** A visitor who has done this induction is not asked again for this many days. 0: every visit. */ validDays: number };
  /** Where to come, and where to park. Shown on the visitor's page and in their email. */ arrival: { address: string; parking: string; mapUrl: string };
  /** The visitor's QR code for the scanner at the entrance. 'off': none. 'reception': it works once reception has checked them in. 'self': it works from the start of the visit, with no stop at reception. */ qr: 'off' | 'reception' | 'self';
}
const ASK = ['no', 'optional', 'required'], tidy = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim().slice(0, max);
const DEFAULTS: PreRegSettings = { enabled: false, emailLink: true, required: false, phone: 'required', company: 'optional', vehicle: 'no',
  terms: { enabled: false, title: 'Terms and conditions of entry', text: '' }, induction: { enabled: false, title: 'Site induction', text: '', sections: [], url: '', questions: [], passMark: 0, validDays: 0 },
  arrival: { address: '', parking: '', mapUrl: '' }, qr: 'off' };

export class PreRegService {
  private svc: AccessService; private key: string;
  /** The address people reach this system on, for links in emails. Absent: no email can carry a link. */ baseUrl?: string;
  /** Send an email. Absent: links are only shown to reception to pass on. */ mail?: (tenant: string, to: string, subject: string, text: string) => Promise<void>;
  constructor(svc: AccessService, secretKey: string) { this.svc = svc; this.key = secretKey; }

  settings(tenant: string): PreRegSettings {
    let v: any = {}; try { v = JSON.parse(this.svc.store.getSetting(tenant, 'prereg.settings') ?? '{}'); } catch { /* the defaults */ }
    return { ...DEFAULTS, ...v, terms: { ...DEFAULTS.terms, ...(v.terms ?? {}) }, induction: { ...DEFAULTS.induction, ...(v.induction ?? {}) }, arrival: { ...DEFAULTS.arrival, ...(v.arrival ?? {}) }, qr: v.qr === 'reception' || v.qr === 'self' ? v.qr : 'off' };
  }
  setSettings(tenant: string, input: any, actor = 'system'): PreRegSettings {
    const cur = this.settings(tenant), flag = (v: unknown, d: boolean) => (v === undefined ? d : v === true), ask = (v: unknown, d: Ask, what: string): Ask => { if (v === undefined) return d; if (!ASK.includes(v as string)) throw new HttpError(400, `${what}: choose not asked, optional or required`); return v as Ask; };
    const url = input?.induction?.url === undefined ? cur.induction.url : tidy(input.induction.url, 500);
    if (url && !/^https:\/\/[^\s]+$/i.test(url)) throw new HttpError(400, 'the induction link must start with https://');
    const mapUrl = input?.arrival?.mapUrl === undefined ? cur.arrival.mapUrl : tidy(input.arrival.mapUrl, 500); if (mapUrl && !/^https:\/\/[^\s]+$/i.test(mapUrl)) throw new HttpError(400, 'the map link must start with https://');
    let sections = cur.induction.sections, questions = cur.induction.questions;
    if (input?.induction?.sections !== undefined) { if (!Array.isArray(input.induction.sections) || input.induction.sections.length > 30) throw new HttpError(400, 'an induction has up to 30 parts'); sections = input.induction.sections.map((x: any) => ({ heading: tidy(x?.heading, 100), text: tidy(x?.text, 5000) })).filter((x: any) => x.heading || x.text); }
    if (input?.induction?.questions !== undefined) { if (!Array.isArray(input.induction.questions) || input.induction.questions.length > 20) throw new HttpError(400, 'an induction has up to 20 questions');
      questions = input.induction.questions.map((x: any, i: number) => { const q = tidy(x?.q, 300), options = (Array.isArray(x?.options) ? x.options : []).map((o: unknown) => tidy(o, 200)).filter(Boolean), correct = Number(x?.correct);
        if (!q) throw new HttpError(400, `question ${i + 1} has no wording`); if (options.length < 2 || options.length > 6) throw new HttpError(400, `question ${i + 1} needs 2 to 6 answers to choose from`); if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) throw new HttpError(400, `question ${i + 1}: mark which answer is right`); return { q, options, correct }; }); }
    const whole = (v: unknown, d: number, max: number, what: string) => { if (v === undefined || v === '') return d; const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > max) throw new HttpError(400, `${what} must be a whole number from 0 to ${max}`); return n; };
    const passMark = whole(input?.induction?.passMark, cur.induction.passMark, 20, 'the pass mark'), validDays = whole(input?.induction?.validDays, cur.induction.validDays, 3650, 'the days an induction stays valid');
    if (passMark > questions.length) throw new HttpError(400, 'the pass mark is more than the number of questions');
    const qr = input?.qr === undefined ? cur.qr : input.qr === 'off' || input.qr === 'reception' || input.qr === 'self' ? input.qr : (() => { throw new HttpError(400, 'the QR code: choose off, after check-in at reception, or without reception'); })();
    const next: PreRegSettings = { enabled: flag(input?.enabled, cur.enabled), emailLink: flag(input?.emailLink, cur.emailLink), required: flag(input?.required, cur.required),
      phone: ask(input?.phone, cur.phone, 'mobile number'), company: ask(input?.company, cur.company, 'company'), vehicle: ask(input?.vehicle, cur.vehicle, 'vehicle registration'),
      terms: { enabled: flag(input?.terms?.enabled, cur.terms.enabled), title: tidy(input?.terms?.title ?? cur.terms.title, 100) || DEFAULTS.terms.title, text: tidy(input?.terms?.text ?? cur.terms.text, 20000) },
      induction: { enabled: flag(input?.induction?.enabled, cur.induction.enabled), title: tidy(input?.induction?.title ?? cur.induction.title, 100) || DEFAULTS.induction.title, text: tidy(input?.induction?.text ?? cur.induction.text, 20000), sections, url, questions, passMark, validDays },
      arrival: { address: tidy(input?.arrival?.address ?? cur.arrival.address, 500), parking: tidy(input?.arrival?.parking ?? cur.arrival.parking, 2000), mapUrl }, qr };
    if (next.terms.enabled && !next.terms.text) throw new HttpError(400, 'type the terms and conditions before switching them on');
    if (next.induction.enabled && !next.induction.text && !next.induction.url && !next.induction.sections.length) throw new HttpError(400, 'write the induction, or give a link to it, before switching it on');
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
    const state = visit.status === 'cancelled' ? 'cancelled' : visit.prereg && (visit.status === 'invited' || visit.status === 'checked_in') && now <= Date.parse(visit.expectedTo) ? 'done' : visit.status !== 'invited' || now > Date.parse(visit.expectedTo) ? 'over' : 'open';
    const held = s.induction.enabled ? this.heldInduction(tenant, visit, now) : undefined, i = s.induction;
    return { state, firstName: p?.firstName ?? visit.visitorName.split(' ')[0], host: visit.hostName, purpose: visit.purpose, from: visit.expectedFrom, to: visit.expectedTo,
      ask: { phone: s.phone, company: s.company, vehicle: s.vehicle }, have: { phone: p?.phone ?? '', company: p?.company ?? visit.company ?? '', vehicle: visit.prereg?.vehicle ?? '' },
      terms: s.terms.enabled ? { title: s.terms.title, text: s.terms.text } : null,
      induction: i.enabled && !held ? { title: i.title, text: i.text, sections: i.sections, url: i.url, questions: i.questions.map(x => ({ q: x.q, options: x.options })), need: i.passMark || i.questions.length } : null, inductionHeld: held ? { title: i.title, at: held.at, until: held.until } : null,
      arrival: { place: visit.place ?? '', address: s.arrival.address, parking: s.arrival.parking, mapUrl: s.arrival.mapUrl }, doneAt: visit.prereg?.at,
      qr: state === 'done' && visit.prereg?.qr && s.qr !== 'off' ? { svg: qrSvg(visit.prereg.qr), number: visit.prereg.qr, ready: visit.status === 'checked_in', how: s.qr } : null };
  }
  /** What the induction says now, as a short mark: an induction that has been reworded must be done again. */
  private inductionVersion(tenant: string) { const i = this.settings(tenant).induction; return createHash('sha256').update(JSON.stringify([i.title, i.text, i.sections, i.url, i.questions])).digest('hex').slice(0, 12); }
  /** An earlier induction by the same visitor (same email address) that still counts. */
  private heldInduction(tenant: string, visit: Visit, now: number): { at: string; until: string } | undefined {
    const s = this.settings(tenant), days = s.induction.validDays; if (!days) return undefined;
    const mail = (id?: string) => (id ? this.svc.store.getPerson(tenant, id)?.email?.toLowerCase() : undefined), mine = mail(visit.personId), ver = this.inductionVersion(tenant); if (!mine) return undefined;
    let best: string | undefined;
    for (const v of this.svc.store.listVisits(tenant) as Visit[]) { const at = v.prereg?.inductionAt; if (!at || v.id === visit.id || v.prereg?.inductionV !== ver || mail(v.personId) !== mine) continue; if (Date.parse(at) + days * 86_400_000 > now && (!best || at > best)) best = at; }
    return best ? { at: best, until: new Date(Date.parse(best) + days * 86_400_000).toISOString() } : undefined;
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
    const held = s.induction.enabled ? this.heldInduction(tenant, visit, now) : undefined, doInduction = s.induction.enabled && !held; let score: number | undefined;
    if (doInduction && s.induction.questions.length) {
      const given: unknown[] = Array.isArray(input?.answers) ? input.answers : [], need = s.induction.passMark || s.induction.questions.length;
      if (s.induction.questions.some((_q, i) => !Number.isInteger(given[i]))) throw new HttpError(400, 'Please answer every induction question.');
      score = s.induction.questions.filter((q, i) => given[i] === q.correct).length;
      if (score < need) throw new HttpError(400, `You answered ${score} of ${s.induction.questions.length} correctly and need ${need}. Please read the induction again and try once more.`);   // which ones were wrong is not said: the induction is there to be read
    }
    if (doInduction && input?.acceptInduction !== true) throw new HttpError(400, `Please read and confirm: ${s.induction.title}.`);
    const at = new Date(now).toISOString(), qr = s.qr === 'off' ? undefined : visit.prereg?.qr ?? String(randomInt(100_000_000, 1_000_000_000));   // nine digits: a number every card and QR reader can carry
    this.svc.store.savePerson({ ...p, phone: phone ?? p.phone, company: company ?? p.company });
    this.svc.store.saveVisit(tenant, { ...visit, company: company ?? visit.company, prereg: { at, termsAt: s.terms.enabled ? at : undefined, inductionAt: doInduction ? at : undefined, inductionV: doInduction ? this.inductionVersion(tenant) : undefined, inductionFrom: held?.at, score, vehicle, qr } } as any);
    this.svc.store.audit(tenant, 'visitor', 'prereg.done', { visit: visit.id, terms: s.terms.enabled, induction: s.induction.enabled });   // that they accepted, and when: the proof the site may need later
    if (s.qr === 'self') { try { this.arrive(tenant, visit.id, now); } catch { /* not yet time, or reception must look first: the tick tries again */ } }
    return { ok: true, at };
  }
  /** Check a visitor in without reception, so their QR code works at the entrance. Only from the start of the visit, and only where the client chose that. */
  checkIn?: (tenant: string, visitId: string, now: number) => unknown;
  private arrive(tenant: string, visitId: string, now: number) { const v = this.svc.store.getVisit(tenant, visitId) as Visit | undefined; if (!v || v.status !== 'invited' || !v.prereg?.qr || now < Date.parse(v.expectedFrom) || now > Date.parse(v.expectedTo)) return; this.checkIn?.(tenant, visitId, now); }
  /** Run every minute: visitors who have pre-registered and whose visit has started are let in by their QR code, where the client chose that. */
  tick(tenant: string, now = Date.now()) { if (this.settings(tenant).qr !== 'self' || !this.settings(tenant).enabled) return; for (const v of this.svc.store.listVisits(tenant) as Visit[]) if (v.status === 'invited' && v.prereg?.qr) { try { this.arrive(tenant, v.id, now); } catch (e: any) { console.error('visitor not let in by QR', tenant, String(e?.message ?? e)); } } }
  tickAll(now = Date.now()) { for (const t of this.svc.store.tenants()) { try { this.tick(t, now); } catch (e) { console.error('pre-registration error', t, e); } } }
  /** The number in a visitor's QR code, given to the terminals as their card when they are checked in. */
  cardFor(tenant: string, visit: Visit): string | undefined { const s = this.settings(tenant); return s.enabled && s.qr !== 'off' ? visit.prereg?.qr : undefined; }

  /** Why reception cannot check this visitor in yet, when pre-registration is required. */
  blocks(tenant: string, visit: Visit): string | undefined { const s = this.settings(tenant); return s.enabled && s.required && !visit.prereg ? `${visit.visitorName} has not pre-registered yet. Send them the link, or let them do it on their phone now.` : undefined; }
  /** A visit was booked: email the visitor their link. */
  async invited(tenant: string, visit: Visit, email?: string): Promise<'sent' | 'no email address' | 'no address for links' | 'off' | 'failed'> {
    const s = this.settings(tenant); if (!s.enabled || !s.emailLink) return 'off'; if (!email) return 'no email address'; if (!this.baseUrl || !this.mail) return 'no address for links';
    const steps = [s.phone !== 'no' || s.company !== 'no' || s.vehicle !== 'no' ? 'check your details' : '', s.terms.enabled ? `accept the ${s.terms.title.toLowerCase()}` : '', s.induction.enabled ? `complete the ${s.induction.title.toLowerCase()}` : ''].filter(Boolean);
    try { await this.mail(tenant, email, `Your visit to ${visit.hostName}: please register before you arrive`, `${visit.hostName} is expecting you on ${visit.expectedFrom.slice(0, 10)}${visit.place ? ` in ${visit.place}` : ''}.\n\nBefore you arrive, please ${steps.join(', ') || 'confirm your visit'}:\n${this.baseUrl}${this.path(tenant, visit.id)}\n\n${s.arrival.address ? `Address: ${s.arrival.address}\n` : ''}${s.arrival.parking ? `Parking: ${s.arrival.parking}\n` : ''}${s.arrival.mapUrl ? `Map: ${s.arrival.mapUrl}\n` : ''}${s.qr !== 'off' ? 'When you have registered, the page shows a QR code. ' + (s.qr === 'self' ? 'Scan it at the entrance to come in.' : 'Once reception has checked you in, scan it at the entrance.') + '\n' : ''}\n${s.required ? 'You cannot be checked in at reception until this is done.' : 'It makes check-in at reception quicker.'}`); return 'sent'; } catch { return 'failed'; }
  }
}
