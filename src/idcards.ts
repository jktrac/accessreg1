// ID cards: what is printed on them, and an optional retouched photo for the card.
//  - The layout (one of a few designs), its colour and which details show are the customer's choice.
//  - The card shows the photo on the person's record. Nothing here goes to the terminals.
//  - Optionally, and only with the person's own agreement, an outside AI image service retouches that photo lightly for the
//    card: lighting, skin and background. The retouched copy is shown beside the original and used only once someone
//    approves it. The terminals always keep the real photo: face recognition must match the real face.
// Cards are printed by the browser at card size (CR80, 85.6 x 54 mm), so any card printer with a driver works; the Zebra ZC100 is the first one aimed at.
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import { qrSvg } from './qr.ts';
import { hostProblem } from './sso.ts';

export const TEMPLATES: Record<string, { name: string; portrait: boolean; about: string }> = {
  classic: { name: 'Classic', portrait: false, about: 'A coloured band across the top, photo on the left' },
  bold: { name: 'Bold', portrait: false, about: 'A coloured panel holding the photo, large name' },
  minimal: { name: 'Minimal', portrait: false, about: 'White, with a thin coloured edge and the photo on the right' },
  portrait: { name: 'Portrait', portrait: true, about: 'Upright, photo in the middle, for cards worn on a lanyard' },
  banner: { name: 'Banner', portrait: false, about: 'A coloured band along the bottom with your heading, photo on the left' },
  sidebar: { name: 'Sidebar', portrait: false, about: 'A coloured panel on the right holding the photo' },
  frame: { name: 'Frame', portrait: false, about: 'A coloured border all round, heading centred at the top' },
  dark: { name: 'Dark', portrait: false, about: 'A charcoal card with light text and your colour as the accent' },
  lanyard: { name: 'Lanyard', portrait: true, about: 'Upright, a coloured top with a round photo set into it' },
  solid: { name: 'Solid', portrait: true, about: 'Upright, your colour all over, white text' },
};
/** Typefaces a card can be set in: ones every computer and printer driver has, so the print matches the screen. */
export const FONTS: Record<string, string> = {
  Arial: 'Arial, Helvetica, sans-serif', Verdana: 'Verdana, Geneva, sans-serif', Tahoma: 'Tahoma, Geneva, sans-serif', 'Trebuchet MS': '"Trebuchet MS", Arial, sans-serif',
  Georgia: 'Georgia, "Times New Roman", serif', 'Times New Roman': '"Times New Roman", Times, serif', 'Courier New': '"Courier New", Courier, monospace',
};
/** Sizes an administrator can set, each with the range that still fits a card. Type sizes are in points. */
export const SIZES: Record<string, { label: string; min: number; max: number; step: number; unit: string }> = {
  photoScale: { label: 'Photo size', min: 60, max: 140, step: 5, unit: '%' }, logoScale: { label: 'Logo size', min: 50, max: 300, step: 5, unit: '%' }, qrScale: { label: 'QR code size', min: 60, max: 160, step: 5, unit: '%' }, headingSize: { label: 'Heading', min: 6, max: 16, step: 0.5, unit: 'pt' },
  nameSize: { label: 'Name', min: 8, max: 20, step: 0.5, unit: 'pt' }, textSize: { label: 'Other details', min: 5, max: 12, step: 0.5, unit: 'pt' },
  kindSize: { label: 'Employee / contractor / visitor label', min: 5, max: 14, step: 0.5, unit: 'pt' },
};
/** The types of people a card can be made for. Each can have its own design and colour, so a visitor's card is told from an employee's at a glance. */
export const KINDS: Record<string, string> = { employee: 'Employees', contractor: 'Contractors', visitor: 'Visitors' };
export type KindLook = { /** A design from TEMPLATES. Empty: the main design. */ template: string; /** #rrggbb. Empty: the main colour. */ accent: string };
export const FIELDS: Record<string, string> = {
  photo: 'Photo', name: 'Name', userNo: 'User number', kind: 'Employee, contractor or visitor', occupation: 'Occupation', department: 'Department', branch: 'Branch',
  company: 'Company', validTo: 'Valid until (access end date)', qr: 'QR code of the user number', logo: 'Your logo',
};
export interface CardSettings {
  template: string; /** A colour as #rrggbb. */ accent: string; fields: string[]; /** The words at the head of the card. Empty: your company name. */ heading: string;
  /** Even out dark or washed-out photos when the card is drawn. The stored photo is not changed. */ improve: boolean;
  /** The typeface (a name from FONTS), the photo's size as a percentage of the design's own, and type sizes in points. */ font: string; photoScale: number; logoScale: number; qrScale: number; headingSize: number; nameSize: number; textSize: number; kindSize: number;
  /** Print each type of person in its own design and colour (`kinds`). Off: every card uses the main design. */ byKind: boolean; kinds: Record<string, KindLook>;
  retouch: { enabled: boolean; url: string; model: string; hasKey: boolean };
}
export interface CardPhotoState { consentAt?: string; consentBy?: string; pendingAt?: string; approvedAt?: string; approvedBy?: string }
const DEFAULTS: Omit<CardSettings, 'retouch'> & { retouch: { enabled: boolean; url: string; model: string } } = {
  template: 'classic', accent: '#1c63d5', fields: ['photo', 'name', 'userNo', 'department', 'company', 'logo'], heading: '', improve: true, font: 'Arial', photoScale: 100, logoScale: 100, qrScale: 100, headingSize: 10, nameSize: 12, textSize: 7.5, kindSize: 6.5,
  byKind: false, kinds: { employee: { template: '', accent: '' }, contractor: { template: '', accent: '#c2570c' }, visitor: { template: '', accent: '#1f7a4d' } },
  retouch: { enabled: false, url: 'https://api.openai.com/v1/images/edits', model: 'gpt-image-1' },
};
/** What the image service is asked to do. Fixed here on purpose: a card has to stay a true likeness of its holder. */
export const RETOUCH_PROMPT = 'Lightly retouch this identity card photo of a real person, as a portrait studio would. Even out the lighting and colour, soften skin blemishes and shine a little, '
  + 'and make the background a plain, light, neutral colour. Keep it the same person and a true likeness: do not change the face shape, features, expression, apparent age, skin tone, hair, facial hair, glasses, '
  + 'head covering, clothing or pose, and do not add or remove anything. Head and shoulders, facing the camera, photographic and natural.';
const MAX_OUT = 6_000_000;
const kindOf = (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : undefined;

export class IdCardService {
  private svc: AccessService;
  /** How the image service is reached. Tests replace it. */ fetch: typeof fetch = (...a) => fetch(...a);
  /** Whether an address is one this server may call. Tests replace it. */ allowed: (url: string) => Promise<string | undefined> = async url => { try { return await hostProblem(new URL(url), false); } catch { return 'it is not a web address'; } };
  constructor(svc: AccessService) { this.svc = svc; }

  settings(tenant: string): CardSettings {
    let s: any = {}; try { s = JSON.parse(this.svc.store.getSetting(tenant, 'idcards.settings') ?? '{}'); } catch { /* defaults */ }
    const kinds: Record<string, KindLook> = {}; for (const k of Object.keys(KINDS)) kinds[k] = { ...DEFAULTS.kinds[k], ...(s.kinds?.[k] ?? {}) };
    return { ...DEFAULTS, ...s, kinds, retouch: { ...DEFAULTS.retouch, ...(s.retouch ?? {}), hasKey: !!this.svc.store.getSecretSetting(tenant, 'idcards.key') } };
  }
  /** `retouch.key`: a new key; an empty string keeps the one on file; null removes it. */
  setSettings(tenant: string, input: any, actor = 'system'): CardSettings {
    const cur = this.settings(tenant), template = String(input?.template ?? cur.template), accent = String(input?.accent ?? cur.accent).toLowerCase();
    if (!TEMPLATES[template]) throw new HttpError(400, 'that card design does not exist');
    if (!/^#[0-9a-f]{6}$/.test(accent)) throw new HttpError(400, 'the colour must look like #1c63d5');
    const fields = Array.isArray(input?.fields) ? [...new Set(input.fields.map(String))] as string[] : cur.fields;
    for (const f of fields) if (!FIELDS[f]) throw new HttpError(400, `"${f}" is not something a card can show`);
    if (!fields.includes('name') && !fields.includes('photo') && !fields.includes('userNo')) throw new HttpError(400, 'a card needs at least a name, a photo or a user number');
    const font = String(input?.font ?? cur.font); if (!FONTS[font]) throw new HttpError(400, 'that typeface cannot be used on a card');
    const sizes: Record<string, number> = {};
    for (const [k, lim] of Object.entries(SIZES)) { const v = input?.[k] === undefined ? (cur as any)[k] : Number(input[k]); if (!Number.isFinite(v) || v < lim.min || v > lim.max) throw new HttpError(400, `${lim.label}: ${lim.min} to ${lim.max} ${lim.unit}`); sizes[k] = Math.round(v * 2) / 2; }
    const kinds: Record<string, KindLook> = {};
    for (const [k, label] of Object.entries(KINDS)) { const v = input?.kinds?.[k] ?? {}, t = String(v.template ?? cur.kinds[k].template), a = String(v.accent ?? cur.kinds[k].accent).toLowerCase();
      if (t && !TEMPLATES[t]) throw new HttpError(400, `${label}: that card design does not exist`); if (a && !/^#[0-9a-f]{6}$/.test(a)) throw new HttpError(400, `${label}: the colour must look like #1c63d5`); kinds[k] = { template: t, accent: a }; }
    const byKind = input?.byKind === undefined ? cur.byKind : input.byKind === true;
    const heading = String(input?.heading ?? cur.heading).trim().slice(0, 40), r = input?.retouch ?? {};
    const url = String(r.url ?? cur.retouch.url).trim(), model = String(r.model ?? cur.retouch.model).trim().slice(0, 80), enabled = r.enabled === undefined ? cur.retouch.enabled : r.enabled === true;
    if ((enabled || r.url !== undefined) && !/^https:\/\/[^\s/]+\//i.test(url)) throw new HttpError(400, 'the image service address must start with https://');
    if (r.key === null) this.svc.store.deleteSetting(tenant, 'idcards.key');
    else if (typeof r.key === 'string' && r.key.trim()) this.svc.store.setSecretSetting(tenant, 'idcards.key', r.key.trim());
    if (enabled && !this.svc.store.getSecretSetting(tenant, 'idcards.key')) throw new HttpError(400, 'photo retouch needs the key of your image service');
    this.svc.store.setSetting(tenant, 'idcards.settings', JSON.stringify({ template, accent, fields, heading, font, ...sizes, byKind, kinds, improve: input?.improve === undefined ? cur.improve : input.improve === true, retouch: { enabled, url, model } }));
    this.svc.store.audit(tenant, actor, 'idcards.settings', { template, fields, byKind, retouch: enabled });
    return this.settings(tenant);
  }

  /** What a card needs for each person asked for, in the order asked. The photo is the approved retouched one where there is one, else the photo on the record. */
  cards(tenant: string, ids: unknown, keep?: (personId: string) => boolean) {
    if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, 'choose at least one person');
    if (ids.length > 200) throw new HttpError(400, 'print 200 cards at a time at most');
    const out = [];
    for (const id of ids.map(String)) {
      const p = this.svc.store.getPerson(tenant, id); if (!p || p.status === 'deleted' || (keep && !keep(id))) continue;
      const state = p.cardPhoto as CardPhotoState | undefined, approved = state?.approvedAt ? this.svc.store.getSecretSetting(tenant, 'cardphoto.' + id) : undefined, photo = approved ?? this.svc.getPhoto(tenant, id);
      out.push({ id, name: `${p.firstName} ${p.lastName}`.trim(), userNo: p.userNo ?? '', type: p.kind === 'contractor' || p.kind === 'visitor' ? p.kind : 'employee', kind: p.kind === 'contractor' ? 'Contractor' : p.kind === 'visitor' ? 'Visitor' : 'Employee', occupation: p.occupation ?? '', department: p.department ?? '',
        branch: p.branch ?? '', company: p.company ?? '', validTo: p.expiresAt ? p.expiresAt.slice(0, 10) : '', photo: photo ?? null, photoType: photo ? kindOf(Buffer.from(photo.slice(0, 24), 'base64')) ?? 'image/jpeg' : null, retouched: !!approved,
        qr: p.userNo ? qrSvg(String(p.userNo)) : null });                    // drawn only when the design shows it
    }
    this.svc.store.audit(tenant, 'system', 'idcards.read', { count: out.length });
    return out;
  }

  // ---- the retouched photo for the card
  state(tenant: string, id: string) {
    const p = this.svc.store.getPerson(tenant, id); if (!p || p.status === 'deleted') throw new HttpError(404, 'person not found');
    const st = ((p as any).cardPhoto ?? {}) as CardPhotoState, mime = (b?: string) => b ? kindOf(Buffer.from(b.slice(0, 24), 'base64')) ?? 'image/jpeg' : null;
    const pending = st.pendingAt ? this.svc.store.getSecretSetting(tenant, 'cardphoto.pending.' + id) : undefined, approved = st.approvedAt ? this.svc.store.getSecretSetting(tenant, 'cardphoto.' + id) : undefined;
    return { state: st, original: this.svc.getPhoto(tenant, id) ?? null, pending: pending ?? null, pendingType: mime(pending), approved: approved ?? null, approvedType: mime(approved), enabled: this.settings(tenant).retouch.enabled };
  }
  private put(tenant: string, id: string, st: CardPhotoState | undefined) { const p = this.svc.store.getPerson(tenant, id); if (p) this.svc.store.savePerson({ ...p, cardPhoto: st && Object.keys(st).length ? st : undefined } as any); }
  /** Send the record photo to the image service. Needs the person's own agreement, which is written down with who recorded it. The result waits for approval. */
  async retouch(tenant: string, id: string, input: any, actor: string, now = Date.now()) {
    const s = this.settings(tenant); if (!s.retouch.enabled) throw new HttpError(409, 'Photo retouch is switched off. An administrator switches it on under ID cards.');
    const p = this.svc.store.getPerson(tenant, id); if (!p || p.status === 'deleted') throw new HttpError(404, 'person not found');
    if (input?.consent !== true) throw new HttpError(400, 'the person must agree first: their photo is sent to an outside image service');
    const photo = this.svc.getPhoto(tenant, id); if (!photo) throw new HttpError(409, 'this person has no photo on their record');
    const key = this.svc.store.getSecretSetting(tenant, 'idcards.key'); if (!key) throw new HttpError(409, 'the key of the image service is missing');
    const bad = await this.allowed(s.retouch.url); if (bad) throw new HttpError(409, `the image service address cannot be used: ${bad}`);
    const form = new FormData(); form.set('model', s.retouch.model); form.set('prompt', RETOUCH_PROMPT); form.set('output_format', 'jpeg');
    form.append('image[]', new Blob([Buffer.from(photo, 'base64')], { type: 'image/jpeg' }), 'photo.jpg');
    let res: Response; try { res = await this.fetch(s.retouch.url, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(120_000) }); }
    catch (e) { throw new HttpError(502, `The image service could not be reached: ${e instanceof Error ? e.message : e}`); }
    const text = await res.text(); let j: any; try { j = JSON.parse(text); } catch { j = undefined; }
    if (!res.ok) throw new HttpError(502, `The image service refused the photo (${res.status}): ${String(j?.error?.message ?? text).slice(0, 300)}`);
    const b64 = j?.data?.[0]?.b64_json; if (typeof b64 !== 'string' || !b64) throw new HttpError(502, 'The image service answered without a picture.');
    const img = Buffer.from(b64, 'base64'); if (!kindOf(img)) throw new HttpError(502, 'The image service sent something that is not a picture.'); if (img.length > MAX_OUT) throw new HttpError(502, 'The image service sent a picture that is too large.');
    const st = ((p as any).cardPhoto ?? {}) as CardPhotoState;
    this.svc.store.setSecretSetting(tenant, 'cardphoto.pending.' + id, img.toString('base64'));
    this.put(tenant, id, { ...st, consentAt: st.consentAt ?? new Date(now).toISOString(), consentBy: st.consentBy ?? actor, pendingAt: new Date(now).toISOString() });
    this.svc.store.audit(tenant, actor, 'idcard.retouch', { id, bytes: img.length });
    return this.state(tenant, id);
  }
  /** Use the waiting retouched photo on the card, or throw it away. */
  decide(tenant: string, id: string, use: unknown, actor: string, now = Date.now()) {
    const p = this.svc.store.getPerson(tenant, id); if (!p) throw new HttpError(404, 'person not found');
    const st = ((p as any).cardPhoto ?? {}) as CardPhotoState, pending = st.pendingAt ? this.svc.store.getSecretSetting(tenant, 'cardphoto.pending.' + id) : undefined;
    if (!pending) throw new HttpError(409, 'there is no retouched photo waiting');
    if (use === true) { this.svc.store.setSecretSetting(tenant, 'cardphoto.' + id, pending); this.put(tenant, id, { consentAt: st.consentAt, consentBy: st.consentBy, approvedAt: new Date(now).toISOString(), approvedBy: actor }); }
    else this.put(tenant, id, { consentAt: st.consentAt, consentBy: st.consentBy, approvedAt: st.approvedAt, approvedBy: st.approvedBy });
    this.svc.store.deleteSetting(tenant, 'cardphoto.pending.' + id);
    this.svc.store.audit(tenant, actor, use === true ? 'idcard.retouch_used' : 'idcard.retouch_discarded', { id });
    return this.state(tenant, id);
  }
  /** Go back to the real photo on the card, and forget the agreement. */
  remove(tenant: string, id: string, actor: string) { this.svc.dropCardPhotos(tenant, id); this.put(tenant, id, undefined); this.svc.store.audit(tenant, actor, 'idcard.retouch_removed', { id }); }
}
