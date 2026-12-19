import { randomUUID } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { HourCategoryService } from './hourcats.ts';

/**
 * Employee notes, note types and the employee rating (Time Register).
 *
 * A note records something about a person on a day: sick, absent without leave, late with a reason, a warning, a commendation.
 * Each note has a type from the client's own list. A type carries points, and a person's rating is the sum of the points of
 * their notes since the last note of a type that resets the rating. There is no limit on the number of note types.
 */
export interface NoteType {
  id: string; /** Short code (abbreviation), unique in the account. */ code: string; name: string;
  /** Points a note of this type adds to the person's rating: negative for a mark against them, positive for one in their favour. */
  points: number;
  /** A note of this type starts the rating again from nought. */
  resetsRating?: boolean;
  /** A document is expected with it, such as a sick note: the note records whether it was received, with its particulars. */
  wantsDocument?: boolean;
  /** A note of this type means the person had permission to be away that day. Pay rate rules read it (absentNoPermission). */
  permission?: boolean;
  /** The hour category that hours given with a note of this type are added to (sick leave, say). */
  categoryId?: string;
  retired?: boolean;
}
export interface NoteDocument { received: boolean; reference?: string; issuedBy?: string; practiceNo?: string }
export interface EmployeeNote { id: string; personId: string; date: string; typeId: string; text?: string; document?: NoteDocument; by: string; at: string }

const DATE = /^\d{4}-\d{2}-\d{2}$/, CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/;
const tidy = (v: unknown, n: number) => String(v ?? '').trim().slice(0, n);

export class NoteService {
  private svc: AccessService; private hours?: HourCategoryService;
  constructor(svc: AccessService, hours?: HourCategoryService) { this.svc = svc; this.hours = hours; }
  private get store() { return this.svc.store; }

  types(tenant: string): NoteType[] { try { const v = JSON.parse(this.store.getSetting(tenant, 'tna.notetypes') ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; } }

  /** Replaces the list of note types. A type that notes have been written with cannot be left out: retire it instead. */
  setTypes(tenant: string, input: any, actor: string): NoteType[] {
    if (!Array.isArray(input?.types)) throw new HttpError(400, 'types must be a list');
    const cur = this.types(tenant), known = new Set(cur.map(t => t.id)), seen = new Set<string>(), codes = new Set<string>(), cats = new Set((this.hours?.settings(tenant).categories ?? []).map(c => c.id));
    const types: NoteType[] = input.types.map((t: any, i: number) => {
      const code = tidy(t?.code, 40), name = tidy(t?.name, 60), at = `line ${i + 1}${code ? ` (${code})` : ''}`;
      if (!CODE.test(code)) throw new HttpError(400, `${at}: a code is 1 to 20 letters, digits, dots, dashes or underscores`);
      if (codes.has(code.toLowerCase())) throw new HttpError(400, `${at}: the code ${code} is used twice`); codes.add(code.toLowerCase());
      if (!name) throw new HttpError(400, `${at}: a name is needed`);
      const points = t?.points === undefined || t?.points === null || t?.points === '' ? 0 : Number(t.points); if (!Number.isFinite(points) || Math.abs(points) > 1000) throw new HttpError(400, `${at}: points are from -1000 to 1000`);
      const categoryId = tidy(t?.categoryId, 80); if (categoryId && !cats.has(categoryId)) throw new HttpError(400, `${at}: the hour category is not in the list`);
      const id = typeof t.id === 'string' && known.has(t.id) && !seen.has(t.id) ? t.id : randomUUID(); seen.add(id);
      return { id, code, name, points, ...(t?.resetsRating === true ? { resetsRating: true } : {}), ...(t?.wantsDocument === true ? { wantsDocument: true } : {}), ...(t?.permission === true ? { permission: true } : {}), ...(categoryId ? { categoryId } : {}), ...(t?.retired === true ? { retired: true } : {}) };
    });
    const gone = cur.filter(t => !seen.has(t.id));
    if (gone.length) { const used = new Set(this.everyNote(tenant).map(n => n.typeId)), hit = gone.find(t => used.has(t.id)); if (hit) throw new HttpError(409, `${hit.code} has notes written with it: retire the note type instead of removing it`); }
    this.store.setSetting(tenant, 'tna.notetypes', JSON.stringify(types)); this.store.audit(tenant, actor, 'tna.notes.types', { count: types.length, removed: gone.map(t => t.code) });
    return types;
  }

  // ---- notes, kept per person
  private index(tenant: string): string[] { try { return JSON.parse(this.store.getSetting(tenant, 'tna.notes.index') ?? '[]'); } catch { return []; } }
  notesOf(tenant: string, personId: string): EmployeeNote[] { try { return JSON.parse(this.store.getSetting(tenant, 'tna.notes.' + personId) ?? '[]'); } catch { return []; } }
  private put(tenant: string, personId: string, list: EmployeeNote[]) {
    list.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
    const idx = this.index(tenant), has = idx.includes(personId);
    if (list.length) { this.store.setSetting(tenant, 'tna.notes.' + personId, JSON.stringify(list)); if (!has) { idx.push(personId); this.store.setSetting(tenant, 'tna.notes.index', JSON.stringify(idx)); } }
    else { this.store.deleteSetting(tenant, 'tna.notes.' + personId); if (has) this.store.setSetting(tenant, 'tna.notes.index', JSON.stringify(idx.filter(x => x !== personId))); }
  }
  private everyNote(tenant: string): EmployeeNote[] { return this.index(tenant).flatMap(p => this.notesOf(tenant, p)); }

  /**
   * Writes a note of one type on one day for each person chosen. With `minutes`, and a type linked to an hour category, the
   * hours are added to that category for the day as well (they are left out, and counted, where the day is approved or signed).
   */
  add(tenant: string, input: any, actor: string, now = Date.now(), only?: Set<string>) {
    const type = this.types(tenant).find(t => t.id === input?.typeId); if (!type) throw new HttpError(400, 'choose a note type'); if (type.retired) throw new HttpError(400, `${type.code} is retired: choose another note type`);
    const date = String(input?.date ?? ''); if (!DATE.test(date) || Number.isNaN(Date.parse(date))) throw new HttpError(400, 'the date must be YYYY-MM-DD');
    const ids: string[] = Array.isArray(input?.personIds) ? [...new Set<string>(input.personIds.map(String))] : []; if (!ids.length) throw new HttpError(400, 'choose at least one person'); if (ids.length > 2000) throw new HttpError(400, 'at most 2000 people at a time');
    const people = new Map(this.store.listPeople(tenant).map(p => [p.id, p])); for (const id of ids) if (!people.has(id) || (only && !only.has(id))) throw new HttpError(404, 'no such person');
    const text = tidy(input?.text, 500), d = input?.document, at = new Date(now).toISOString();
    const document: NoteDocument | undefined = type.wantsDocument ? { received: d?.received === true, ...(tidy(d?.reference, 60) ? { reference: tidy(d.reference, 60) } : {}), ...(tidy(d?.issuedBy, 80) ? { issuedBy: tidy(d.issuedBy, 80) } : {}), ...(tidy(d?.practiceNo, 40) ? { practiceNo: tidy(d.practiceNo, 40) } : {}) } : undefined;
    let hours: { added: number; locked: number } | undefined;
    if (input?.minutes !== undefined && input.minutes !== null && input.minutes !== '' && Number(input.minutes) !== 0) {
      if (!type.categoryId || !this.hours) throw new HttpError(400, `${type.code} is not linked to an hour category, so it cannot take hours`);
      hours = this.hours.addEntries(tenant, { personIds: ids, categoryId: type.categoryId, from: date, to: date, minutes: Number(input.minutes), days: [0, 1, 2, 3, 4, 5, 6], note: `${type.code}${text ? ': ' + text : ''}`.slice(0, 200) }, actor, now, only);
    }
    for (const pid of ids) this.put(tenant, pid, [...this.notesOf(tenant, pid), { id: randomUUID(), personId: pid, date, typeId: type.id, ...(text ? { text } : {}), ...(document ? { document } : {}), by: actor, at }]);
    this.store.audit(tenant, actor, 'tna.notes.add', { type: type.code, date, people: ids.length });
    return { added: ids.length, ...(hours ? { hoursAdded: hours.added, hoursLeftOut: hours.locked } : {}) };
  }
  /** Marks the document of a note as received (or not), with its particulars. */
  setDocument(tenant: string, input: any, actor: string, only?: Set<string>) {
    const pid = String(input?.personId ?? ''); if (only && !only.has(pid)) throw new HttpError(404, 'no such note'); const list = this.notesOf(tenant, pid), n = list.find(x => x.id === input?.id); if (!n) throw new HttpError(404, 'no such note');
    const d = input?.document; n.document = { received: d?.received === true, ...(tidy(d?.reference, 60) ? { reference: tidy(d.reference, 60) } : {}), ...(tidy(d?.issuedBy, 80) ? { issuedBy: tidy(d.issuedBy, 80) } : {}), ...(tidy(d?.practiceNo, 40) ? { practiceNo: tidy(d.practiceNo, 40) } : {}) };
    this.put(tenant, pid, list); this.store.audit(tenant, actor, 'tna.notes.document', { id: n.id, received: n.document.received }); return n;
  }
  remove(tenant: string, input: any, actor: string, only?: Set<string>) {
    const want = new Set<string>(Array.isArray(input?.ids) ? input.ids.map(String) : []); if (!want.size) throw new HttpError(400, 'choose the notes to remove'); let removed = 0;
    for (const pid of this.index(tenant)) { if (only && !only.has(pid)) continue; const list = this.notesOf(tenant, pid), keep = list.filter(n => !want.has(n.id)); if (keep.length !== list.length) { removed += list.length - keep.length; this.put(tenant, pid, keep); } }
    if (removed) this.store.audit(tenant, actor, 'tna.notes.remove', { notes: removed });
    return { removed };
  }

  /** Notes from `from` to `to`, newest day last, with the person and the type spelt out: the notes report. */
  list(tenant: string, from: string, to: string, q: { personId?: string; typeId?: string } = {}, only?: Set<string>) {
    if (!DATE.test(from) || !DATE.test(to) || to < from) throw new HttpError(400, 'from and to must be dates, YYYY-MM-DD, in order');
    const types = new Map(this.types(tenant).map(t => [t.id, t])), people = new Map(this.store.listPeople(tenant).map(p => [p.id, p]));
    return (q.personId ? [q.personId] : this.index(tenant)).filter(pid => !only || only.has(pid)).flatMap(pid => this.notesOf(tenant, pid)).filter(n => n.date >= from && n.date <= to && (!q.typeId || n.typeId === q.typeId))
      .map(n => { const p = people.get(n.personId), t = types.get(n.typeId); return { id: n.id, personId: n.personId, date: n.date, employeeNo: p?.employeeNo ?? '', name: p ? `${p.firstName} ${p.lastName}`.trim() : '', department: p?.department ?? '', code: t?.code ?? '', type: t?.name ?? '(removed)', points: t?.points ?? 0, text: n.text ?? '',
        documentWanted: !!t?.wantsDocument, documentReceived: n.document ? n.document.received : undefined, reference: n.document?.reference ?? '', issuedBy: n.document?.issuedBy ?? '', practiceNo: n.document?.practiceNo ?? '', by: n.by, at: n.at }; })
      .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.name.localeCompare(b.name));
  }

  /** A person's rating: the points of their notes, in date order, since the last note of a type that resets it. */
  ratingOf(notes: EmployeeNote[], types: Map<string, NoteType>) { let r = 0, since: string | undefined; for (const n of notes) { const t = types.get(n.typeId); if (!t) continue; if (t.resetsRating) { r = 0; since = n.date; } r += t.points; } return { rating: Math.round(r * 100) / 100, since }; }

  /** Everyone on time and attendance with their rating, lowest first: the rating report. */
  ratings(tenant: string, only?: Set<string>) {
    const types = new Map(this.types(tenant).map(t => [t.id, t]));
    return this.store.listPeople(tenant).filter(p => p.tna && p.status !== 'deleted' && p.status !== 'blacklist' && (!only || only.has(p.id))).map(p => { const notes = this.notesOf(tenant, p.id), r = this.ratingOf(notes, types); return { personId: p.id, employeeNo: p.employeeNo ?? '', name: `${p.firstName} ${p.lastName}`.trim(), department: p.department ?? '', rating: r.rating, notes: notes.length, lastNote: notes.length ? notes[notes.length - 1].date : '', ratingSince: r.since ?? '' }; })
      .sort((a, b) => a.rating - b.rating || a.name.localeCompare(b.name));
  }

  /** Starts the rating again for the people chosen, or for everyone, by writing a note of the type that resets it. */
  reset(tenant: string, input: any, actor: string, now = Date.now(), only?: Set<string>) {
    const type = this.types(tenant).find(t => t.resetsRating && !t.retired); if (!type) throw new HttpError(400, 'add a note type that resets the rating first (Settings, Time Register, Note types)');
    const date = DATE.test(String(input?.date ?? '')) ? String(input.date) : new Date(now).toISOString().slice(0, 10);
    const ids = Array.isArray(input?.personIds) && input.personIds.length ? input.personIds.map(String) : this.ratings(tenant, only).filter(r => r.rating !== 0).map(r => r.personId);
    if (!ids.length) return { added: 0 };
    return this.add(tenant, { personIds: ids, typeId: type.id, date, text: tidy(input?.text, 500) || 'Rating reset' }, actor, now, only);
  }

  // ---- privacy: what is held about a person, and its removal
  copyOf(tenant: string, personId: string) { const types = new Map(this.types(tenant).map(t => [t.id, t])); return this.notesOf(tenant, personId).map(n => ({ date: n.date, type: types.get(n.typeId)?.name ?? '', text: n.text, document: n.document, by: n.by, at: n.at })); }
  eraseOf(tenant: string, personId: string) { const n = this.notesOf(tenant, personId).length; if (n) this.put(tenant, personId, []); return n; }
}
