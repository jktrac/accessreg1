// E-maps: pictures of a site, a building or a floor, with the terminals placed on them.
//
// A map is a picture (a floor plan or site plan the client uploads) and the things placed on it: terminals, each with an
// icon, and links to other maps (a building on the site plan opens that building's floors). Maps form a tree through
// `parentId`. What is shown live at each terminal (its state, open alarms, its latest event) comes from live().
import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import { HttpError, type DeviceStatus } from './service.ts';
import type { Alarm } from './alarms.ts';

/** Icons a terminal or a map link can be shown as. The screen draws them; this list is what may be stored. */
export const EMAP_ICONS: Record<string, string> = { door: 'Door', turnstile: 'Turnstile', gate: 'Gate or boom', reader: 'Card reader', face: 'Face terminal', clock: 'Time clock', exit: 'Exit', lift: 'Lift', parking: 'Parking', camera: 'Camera', building: 'Building', floor: 'Floor' };
export interface MapItem { id: string; kind: 'device' | 'map'; /** The terminal, or the map this opens. */ ref: string; /** Position on the picture, 0 to 1 from the left and from the top. */ x: number; y: number; icon: string; label?: string }
export interface EMap { id: string; name: string; parentId?: string; image?: { type: 'png' | 'jpeg'; width: number; height: number; bytes: number }; items: MapItem[]; createdAt: string }
const MAX_IMAGE = 700_000, MAX_MAPS = 100, MAX_ITEMS = 200;

/** What a picture is and how big, from its first bytes. Only PNG and JPEG: nothing that can carry script. */
export function imageInfo(b: Buffer): { type: 'png' | 'jpeg'; width: number; height: number } | undefined {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a && b.toString('latin1', 12, 16) === 'IHDR') return { type: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1]; if (m === 0xff) { i++; continue; }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { type: 'jpeg', height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { i += 2; continue; }
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return undefined;
}

export class EmapService {
  private store: Store;
  constructor(store: Store) { this.store = store; }
  list(tenant: string): EMap[] { return (this.store.listEmaps(tenant) as EMap[]).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })); }   // by name; the screen arranges them as a tree
  private get(tenant: string, id: string): EMap { const m = this.store.getEmap(tenant, id) as EMap | undefined; if (!m) throw new HttpError(404, 'map not found'); return m; }

  private picture(v: unknown): { info: NonNullable<ReturnType<typeof imageInfo>>; data: Buffer } {
    const m = typeof v === 'string' ? /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+=*)$/.exec(v) : null;
    if (!m) throw new HttpError(400, 'the map picture must be a PNG or JPEG image');
    const data = Buffer.from(m[2], 'base64'), info = imageInfo(data);
    if (!info || info.type !== m[1]) throw new HttpError(400, 'the file is not a PNG or JPEG image');
    if (data.length > MAX_IMAGE) throw new HttpError(413, 'the picture is too large: at most 700 KB (the screen shrinks a large picture before sending it)');
    if (info.width < 100 || info.height < 100 || info.width > 8000 || info.height > 8000) throw new HttpError(400, 'the picture must be between 100 and 8000 pixels wide and high');
    return { info, data };
  }
  private items(tenant: string, mapId: string, v: unknown): MapItem[] {
    if (!Array.isArray(v) || v.length > MAX_ITEMS) throw new HttpError(400, `items must be a list of at most ${MAX_ITEMS}`);
    const devices = new Set(this.store.listDevices(tenant).map(d => d.id)), maps = new Set(this.store.listEmaps(tenant).map((m: EMap) => m.id)), seen = new Set<string>();
    return v.map((x: any) => {
      if (!x || (x.kind !== 'device' && x.kind !== 'map') || typeof x.ref !== 'string') throw new HttpError(400, 'each item is a terminal or a link to another map');
      if (x.kind === 'device' && !devices.has(x.ref)) throw new HttpError(400, 'a terminal placed on the map no longer exists');
      if (x.kind === 'map' && (!maps.has(x.ref) || x.ref === mapId)) throw new HttpError(400, 'a link must open another map');
      if (seen.has(x.kind + x.ref)) throw new HttpError(400, 'the same terminal or map is placed twice'); seen.add(x.kind + x.ref);
      if (typeof x.x !== 'number' || typeof x.y !== 'number' || !(x.x >= 0 && x.x <= 1 && x.y >= 0 && x.y <= 1)) throw new HttpError(400, 'a position must be on the picture');
      if (typeof x.icon !== 'string' || !(x.icon in EMAP_ICONS)) throw new HttpError(400, 'choose the icon from the list');
      return { id: typeof x.id === 'string' && /^[\w-]{1,40}$/.test(x.id) ? x.id : randomUUID(), kind: x.kind, ref: x.ref, x: Math.round(x.x * 10000) / 10000, y: Math.round(x.y * 10000) / 10000, icon: x.icon,
        label: typeof x.label === 'string' && x.label.trim() ? x.label.trim().slice(0, 40) : undefined };
    });
  }
  private parent(tenant: string, id: string | undefined, v: unknown): string | undefined {
    if (v === undefined || v === null || v === '') return undefined;
    const all = new Map(this.list(tenant).map(m => [m.id, m]));
    if (typeof v !== 'string' || !all.has(v)) throw new HttpError(400, 'the map this belongs under was not found');
    for (let p: string | undefined = v, n = 0; p; p = all.get(p)?.parentId, n++) if (p === id || n > MAX_MAPS) throw new HttpError(400, 'a map cannot be placed under itself');
    return v;
  }
  save(tenant: string, input: any, actor = 'system'): EMap {
    const old = input?.id ? this.get(tenant, String(input.id)) : undefined;
    if (!old && this.list(tenant).length >= MAX_MAPS) throw new HttpError(400, `at most ${MAX_MAPS} maps`);
    const name = input?.name === undefined && old ? old.name : String(input?.name ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60);
    if (name.length < 1) throw new HttpError(400, 'give the map a name, such as "Head office, ground floor"');
    if (this.list(tenant).some(m => m.id !== old?.id && m.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'a map with that name already exists');
    const id = old?.id ?? randomUUID(), pic = input.image ? this.picture(input.image) : undefined;
    if (!old && !pic) throw new HttpError(400, 'choose the picture for this map: a floor plan or site plan as a PNG or JPEG');
    const m: EMap = { id, name, parentId: input.parentId === undefined && old ? old.parentId : this.parent(tenant, old?.id, input.parentId),
      image: pic ? { ...pic.info, bytes: pic.data.length } : old!.image, items: input.items === undefined ? old?.items ?? [] : this.items(tenant, id, input.items), createdAt: old?.createdAt ?? new Date().toISOString() };
    this.store.saveEmap(tenant, m); if (pic) this.store.putEmapImage(tenant, id, pic.info.type, pic.data);
    this.store.audit(tenant, actor, old ? 'emap.update' : 'emap.create', { id, name, items: m.items.length, picture: !!pic }); return m;
  }
  remove(tenant: string, id: string, actor = 'system') {
    const m = this.get(tenant, id);
    for (const o of this.list(tenant)) {                               // maps under it move up a level, and links to it are taken off the other maps
      if (o.id === id) continue;
      const items = o.items.filter(i => !(i.kind === 'map' && i.ref === id));
      if (o.parentId === id || items.length !== o.items.length) { const next: EMap = { ...o, parentId: o.parentId === id ? m.parentId : o.parentId, items }; this.store.saveEmap(tenant, next); }
    }
    this.store.deleteEmap(tenant, id); this.store.audit(tenant, actor, 'emap.delete', { id, name: m.name });
  }
  image(tenant: string, id: string) { this.get(tenant, id); const i = this.store.getEmapImage(tenant, id); if (!i) throw new HttpError(404, 'this map has no picture'); return i; }

  /**
   * What to draw right now: per terminal its state and why, and per map whether anything on it, or on a map it links to
   * or that sits under it, needs attention. `devices` limits everything to those terminals.
   */
  live(tenant: string, statuses: DeviceStatus[], alarms: Alarm[], devices?: Set<string>) {
    const people = new Map(this.store.listPeople(tenant).map(p => [p.id, `${p.firstName} ${p.lastName}`.trim()])), last = new Map<string, { type: string; time: string; who?: string; reason?: string }>();
    for (const e of this.store.events(tenant, 300)) if (!last.has(e.deviceId)) last.set(e.deviceId, { type: e.type, time: e.time, who: e.userId ? people.get(e.userId) : undefined, reason: e.reason });
    const out: Record<string, { name: string; state: 'ok' | 'alarm' | 'error' | 'unknown'; why: string[]; alarms: number; newAlarms: number; last?: { type: string; time: string; who?: string; reason?: string } }> = {};
    for (const d of statuses) {
      if (devices && !devices.has(d.id)) continue;
      const mine = alarms.filter(a => a.deviceId === d.id && a.status !== 'resolved'), why = [...mine.map(a => `${a.what}${a.count > 1 ? ` (${a.count} times)` : ''}`), ...(!d.online && !d.checking ? ['The terminal is not answering'] : [])];
      out[d.id] = { name: d.name, state: mine.length ? 'alarm' : d.checking ? 'unknown' : d.online ? 'ok' : 'error', why, alarms: mine.length, newAlarms: mine.filter(a => a.status === 'new').length, last: last.get(d.id) };
    }
    const maps = this.list(tenant), red = (id: string, seen = new Set<string>()): boolean => {
      if (seen.has(id)) return false; seen.add(id);
      const m = maps.find(x => x.id === id); if (!m) return false;
      return m.items.some(i => i.kind === 'device' ? ['alarm', 'error'].includes(out[i.ref]?.state) : red(i.ref, seen)) || maps.some(c => c.parentId === id && red(c.id, seen));
    };
    return { devices: out, maps: Object.fromEntries(maps.map(m => [m.id, { attention: red(m.id) }])) };
  }
}
