import { createHash } from 'node:crypto';
import type { AccessEvent, Capabilities, CredentialType, Device, DeviceInfo, DeviceUser, DeviceUserSummary } from '../types.ts';
import { cardAsDecimal } from '../cards.ts';
import type { DeviceDriver } from './driver.ts';
import { zoneOffsetMinutes } from '../time.ts';

/**
 * Uni-Ubi uFace terminals (Uface 5 / CV500 / DV300 families), LAN HTTP interface on port 8090.
 *
 * Endpoint and parameter names come from the vendor's UniversalOfflineSDK. Connect, door open, person create/find and
 * the record log have been checked against one physical terminal (Dec 2026); photos have not. See README "uFace driver".
 * Parsing is deliberately tolerant so a firmware variation degrades to an error message, not bad data.
 *
 * Device options: { password: string, tzOffsetMinutes?: number (the terminal's clock vs UTC; learnt automatically if omitted), timeoutMs?: number, records?: 'findRecords' | 'newFindRecords' }
 */
export class UfaceDriver implements DeviceDriver {
  readonly vendor = 'uface';
  private base = '';
  private pass = '';
  private clockOffset: number | undefined;
  private clockFixed = false;
  private clockConfirmed = false;
  /** Records older than this were made before the clock was last set, so their photo paths show the OLD zone. */ private clockSince = 0;
  /** The time of the record the zone was last learnt from: an older record never overrules a newer one. */ private learntFrom = 0;
  private timeoutMs = 8000;
  private recordsPath = 'newFindRecords';
  private connected = false;
  private verbs = new Map<string, 'GET' | 'POST'>();

  capabilities(): Capabilities {
    return {
      credentials: ['face', 'card', 'pin'], maxCardsPerUser: 1,
      // The terminal has per-person daily time windows but no weekly schedules or groups, so the core's schedules are not pushed.
      accessGroups: false, schedules: false, antiPassback: false,
      // Per person the terminal holds a few time windows that apply every day (person/createPasstime). With "Enforce schedules" ticked on the
      // terminal, the core sends each person's windows for today, every day. Three is the number the vendor's own sample sends two of; NOT yet confirmed on real firmware.
      dailyWindows: 3,
      remoteDoorOpen: true,
      realtimeEvents: false, // events arrive by polling the terminal's record log (see AccessService.pollLogs)
      logPull: true,
      userValidity: false,   // expiry is enforced by the core removing the person when it passes
    };
  }

  async connect(device: Device) {
    const o = (device.options ?? {}) as Record<string, unknown>;
    if (typeof o.password !== 'string' || !o.password) throw new Error('uFace: device password is not set');
    this.base = `http://${device.host}:${device.port ?? 8090}`;
    this.pass = o.password;
    if (typeof o.tzOffsetMinutes === 'number') { this.clockOffset = o.tzOffsetMinutes; this.clockFixed = true; }
    else if (device.timeZone && device.clockSetAt && Number.isFinite(Date.parse(device.clockSetAt))) {      // we set this terminal's zone earlier: take that as its zone until a record made since then says otherwise
      try { this.clockOffset = zoneOffsetMinutes(device.timeZone); this.clockSince = Date.parse(device.clockSetAt); } catch { /* an unknown zone name: learn it from the records */ }
    }
    if (typeof o.timeoutMs === 'number') this.timeoutMs = o.timeoutMs;
    if (o.records === 'findRecords') this.recordsPath = 'findRecords';
    await this.call('POST', 'getDeviceKey', {}); // proves the address and the password
    this.connected = true;
  }
  async disconnect() { this.connected = false; }
  isConnected() { return this.connected; }

  /** One request. The password never appears in an error message. */
  /** People this driver has given time windows since it started, so windows are only cleared where there were some. */
  private timed = new Set<string>();
  private async call(method: 'GET' | 'POST', path: string, params: Record<string, string>): Promise<any> {
    const form = new URLSearchParams({ pass: this.pass, ...params });
    const once = (m: 'GET' | 'POST') => fetch(m === 'GET' ? `${this.base}/${path}?${form}` : `${this.base}/${path}`, {
      method: m, signal: AbortSignal.timeout(this.timeoutMs),
      headers: m === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : undefined,
      body: m === 'POST' ? form.toString() : undefined,
    });
    // Firmware differs on GET vs POST for some calls. It says so either with HTTP 404/405 or with a JSON refusal
    // (code LAN_EXP-1006, "The GET method is not supported."). Try the other verb once and remember what worked.
    const other = (m: 'GET' | 'POST') => m === 'GET' ? 'POST' : 'GET';
    const wrongVerb = (r: Response, j: any) => r.status === 404 || r.status === 405 || (j && j.success === false && (j.code === 'LAN_EXP-1006' || /method is not supported/i.test(String(j.msg))));
    const send = async (m: 'GET' | 'POST') => { const r = await once(m); let j: any; try { j = await r.clone().json(); } catch { j = undefined; } return { r, j }; };
    let r: Response, j: any, used = this.verbs.get(path) ?? method;
    try {
      ({ r, j } = await send(used));
      if (wrongVerb(r, j)) { used = other(used); ({ r, j } = await send(used)); if (!wrongVerb(r, j)) this.verbs.set(path, used); }
    } catch (e: any) {
      this.connected = false;
      throw new Error(`uFace ${path}: terminal unreachable (${e?.name === 'TimeoutError' ? 'timed out' : e?.cause?.code ?? 'network error'})`);
    }
    if (!r.ok) throw new Error(`uFace ${path}: HTTP ${r.status}`);
    if (j === undefined) throw new Error(`uFace ${path}: reply was not JSON`);
    if (j && (j.success === true || (j.success === undefined && j.result === 1))) return j.data;
    throw Object.assign(new Error(`uFace ${path}: ${String(j?.msg || 'refused by terminal').slice(0, 200)}`), { refused: true, code: j?.code });
  }

  async info(): Promise<DeviceInfo> {
    const key = await this.call('POST', 'getDeviceKey', {});
    return { serial: typeof key === 'string' ? key : undefined, clockOffsetMinutes: this.clockOffset };
  }

  /** The terminal's record of a person, or undefined when it has none. */
  private async find(id: string): Promise<any | undefined> {
    let d: any;
    try { d = await this.call('GET', 'person/find', { id }); }
    catch (e: any) {
      // Real firmware answers a lookup of an unknown person with a refusal ("Staff ID does not exist, please call staff registration interface first").
      if (e?.refused && /not exist|registration interface/i.test(e.message)) return undefined;
      throw e;
    }
    return Array.isArray(d) ? d.find(p => p && String(p.id) === id) : d && d.id ? d : undefined;
  }
  private async exists(id: string): Promise<boolean> { return !!(await this.find(id)); }
  private async faceIds(personId: string): Promise<string[]> {
    let d: any;
    // Called only for a person we have just created or updated, so a refusal here means "no photos yet" (exact wording not yet seen on a real terminal).
    try { d = await this.call('POST', 'face/find', { personId }); } catch (e: any) { if (e?.refused) return []; throw e; }
    return (Array.isArray(d) ? d : []).map(f => String(f?.faceId ?? '')).filter(Boolean);
  }

  async upsertUser(u: DeviceUser) {
    if (u.blocked) return this.deleteUser(u.userId); // the terminal has no "blocked" flag: a blocked person must not be on it
    const id = toDeviceId(u.userId);
    // Only identity fields are sent. The terminal then applies its own defaults (face allowed, card allowed, combined modes off).
    // Sending the vendor sample's permission block is refused by real firmware with LAN_EXP-8022 "identify mode conflicts".
    const base = { id, name: u.name, idcardNum: u.cards[0] ? cardAsDecimal(u.cards[0]) ?? u.cards[0] : '' };   // a number typed the VIRDI way is the same card: sent as this terminal reads it
    const current = await this.find(id), path = current ? 'person/update' : 'person/create';
    const warnings: string[] = [];
    // PIN (the terminal calls it the person's "password"). NOT yet run on a real terminal: field names are from a real reply,
    // but the terminal only takes a PIN when its identification mode allows passwords, and refuses otherwise.
    // A PIN is only cleared when the terminal actually holds one, so people without PINs are sent exactly as before.
    const pinFields = u.pin ? { password: u.pin, passwordPermission: 2 } : current?.password ? { password: '', passwordPermission: 1 } : {};
    const send = (person: object) => this.call('POST', path, { person: JSON.stringify(person) });
    try {
      try { await send({ ...base, ...pinFields }); }
      catch (e: any) {
        if (!(u.pin && e?.refused && (e.code === 'LAN_EXP-8022' || /identify mode conflicts/i.test(e.message)))) throw e;
        await send(base); // the person still gets their card and face
        warnings.push('This terminal is not set up to accept PINs, so the PIN was left out. Switch on password identification on the terminal, then press Sync now.');
      }
    } catch (e: any) { throw e?.refused ? await this.explain(e, u) : e; }
    // Today's time windows, where the core worked them out for this terminal. A refusal leaves the person on the terminal without windows
    // (so they are not locked out by a firmware difference) and says so.
    if (u.dayBands !== undefined) {
      const hms = (m: number) => m >= 1440 ? '23:59:59' : `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`;
      try {
        if (u.dayBands === null) { if (this.timed.has(id)) { await this.call('POST', 'person/deletePasstime', { personId: id }); this.timed.delete(id); } }
        else { await this.call('POST', 'person/createPasstime', { personId: id, passtime: (u.dayBands.length ? u.dayBands : [[0, 0]]).map(([a, b]) => `${hms(a)},${a === 0 && b === 0 ? '00:00:01' : hms(b)}`).join(',') }); this.timed.add(id); }
      } catch (e: any) { if (!e?.refused) throw e; warnings.push(`The terminal refused the time windows for today (${e.code ?? ''} ${e.message}), so this person is not restricted by time on it.`.replace('  ', ' ')); }
    }
    // Faces are registration photos (base64 JPEG). The id is derived from the image, so an unchanged photo is never sent twice.
    const want = new Map(u.templates.filter(t => t.type === 'face').slice(0, MAX_FACES).map(t => [faceIdOf(t.data), t.data]));
    // Photos we sent carry our own id prefix. Anything else was enrolled at the terminal itself: those are removed too,
    // unless the person is marked as having terminal-only photos (imported from the terminal, or enrolled there from this app).
    const have = await this.faceIds(id);
    for (const f of have) if (f.startsWith(APP_FACE) ? !want.has(f) : !u.keepUnknownTemplates) await this.call('POST', 'face/delete', { faceId: f });
    for (const [faceId, imgBase64] of want) if (!have.includes(faceId)) await this.call('POST', 'face/create', { personId: id, faceId, imgBase64 });
    return warnings.length ? { warnings } : undefined;
  }

  async deleteUser(userId: string) {
    const id = toDeviceId(userId);
    if (await this.exists(id)) await this.call('POST', 'person/delete', { id }); // removes the person's photos as well
  }

  /**
   * Set the terminal's time zone, then its clock (vendor calls device/setTimeZone and setTime). NOT yet run on a real terminal.
   * The zone goes first so the time we send is shown correctly. What we knew about the terminal's clock is then discarded and learnt again.
   */
  async setClock(timeZone: string) {
    await this.call('POST', 'device/setTimeZone', { timeZone });
    await this.call('POST', 'setTime', { timestamp: String(Date.now()) });
    // The terminal accepted both calls, so report the new zone at once. Until a record made on the terminal confirms it,
    // the log is still queried with a window wide enough for any zone, so nothing can be missed if the terminal did not apply it.
    if (!this.clockFixed) { this.clockOffset = zoneOffsetMinutes(timeZone); this.clockConfirmed = false; this.clockSince = Date.now() - 5000; this.learntFrom = 0; }
  }

  /**
   * Ask the terminal to photograph and register the person standing in front of it (the vendor's face/takeImg call).
   * NOT yet run on a real terminal. The photo stays on this terminal; we see that it worked when a new face id appears.
   */
  async captureFace(userId: string) {
    const id = toDeviceId(userId);
    if (!(await this.exists(id))) throw new Error('this person is not on the terminal yet. Wait for the Sync screen to show no pending changes, then try again');
    await this.call('POST', 'face/takeImg', { personId: id });
  }
  async listFaceIds(userId: string) { return this.faceIds(toDeviceId(userId)); }

  async listUsers(): Promise<DeviceUserSummary[]> {
    const d = await this.call('GET', 'person/find', { id: '-1' });
    return (Array.isArray(d) ? d : []).filter(p => p && p.id !== undefined && String(p.id))
      .map(p => ({ userId: fromDeviceId(String(p.id)), name: p.name ? String(p.name) : undefined, cards: p.idcardNum ? [String(p.idcardNum)] : [] }));
  }
  async listUserIds(): Promise<string[]> { return (await this.listUsers()).map(u => u.userId); }

  /**
   * Turn a terminal's refusal to save a person into something an operator can act on.
   * The terminal's own text is unhelpful ("Database is abnormal, personnel registration failed"), so we look for the usual
   * cause ourselves: the card number is already held by someone else on that terminal. We only say so when we find it.
   */
  private async explain(e: Error, u: DeviceUser): Promise<Error> {
    const said = e.message.replace(/^uFace [^:]+: /, '');
    const card = u.cards[0] ? cardAsDecimal(u.cards[0]) ?? u.cards[0] : undefined;
    if (card) {
      let others: DeviceUserSummary[] = [];
      try { others = await this.listUsers(); } catch { /* keep the original message */ }
      const clash = others.find(o => o.userId !== u.userId && o.cards.includes(card));
      if (clash) return new Error(`Card ending ${card.slice(-4)} is already registered on this terminal to "${clash.name || clash.userId}", so ${u.name} could not be added. ` +
        `On the Devices screen use "Check users" to remove or import that entry, or give ${u.name} a different card. (Terminal said: ${said})`);
    }
    if (/database is abnormal|registration failed/i.test(said)) return new Error(`The terminal could not save ${u.name}. No duplicate card was found on it, so check that its memory is not full and that the name and card number are valid. (Terminal said: ${said})`);
    return e;
  }

  async openDoor() { await this.call('POST', 'device/openDoorControl', { type: '1' }); }

  onEvent() { return () => {}; }

  /**
   * Access records since a moment (ISO). Verified against a real terminal (Dec 2026):
   *  - `newFindRecords` returns every kind of record (face, card, other); `findRecords` returns face records only.
   *  - Each record has `id`, `personId` ("STRANGERBABY" when not recognised), `time` (epoch ms), `isPass`, numeric `type`
   *    (0 = passed), `model` (0 = face, 3 = card), `idcardNum`, and for face records a photo `path`.
   *  - The start/end filter is on the terminal's own wall clock, which may be in any time zone (the tested unit was on UTC+8
   *    in South Africa). Until we know its offset we ask for a window wide enough for every zone; the offset is then learnt
   *    from the first record that carries a photo path, or set explicitly with the tzOffsetMinutes option.
   */
  async pullLogs(since: string): Promise<AccessEvent[]> {
    const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    const off = this.clockFixed || this.clockConfirmed ? this.clockOffset : undefined;
    const start = off === undefined ? Date.parse(since) - 12 * 3_600_000 : Date.parse(since) + off * 60_000 - 60_000;
    const end = Date.now() + (off === undefined ? 14 * 3_600_000 : off * 60_000) + 86_400_000;
    const out: AccessEvent[] = [], sinceMs = Date.parse(since);
    for (let index = 0; index < MAX_PAGES; index++) {
      const params = { personId: '-1', length: String(PAGE), index: String(index), startTime: fmt(start), endTime: fmt(end) };
      let d: any;
      try { d = await this.call('GET', this.recordsPath, this.recordsPath === 'newFindRecords' ? { ...params, model: '-1', order: '1' } : params); }
      catch (e: any) {
        if (e?.refused && /no record|not exist|is 0|empty/i.test(e.message)) break;       // nothing in the window
        if (index === 0 && this.recordsPath === 'newFindRecords' && (e?.refused || /HTTP 404/.test(e.message))) { this.recordsPath = 'findRecords'; index--; continue; } // older firmware
        throw e;
      }
      const records: any[] = Array.isArray(d?.records) ? d.records : Array.isArray(d) ? d : [];
      for (const r of records) { const e = this.toEvent(r); if (e && Date.parse(e.time) >= sinceMs - 60_000) out.push(e); }
      const pages = Number(d?.pageInfo?.size);
      if (!records.length || (Number.isFinite(pages) ? index + 1 >= pages : records.length < PAGE)) break;
    }
    return out;
  }

  private toEvent(r: any): AccessEvent | undefined {
    if (!r || typeof r !== 'object') return undefined;
    const t = typeof r.time === 'number' ? r.time : /^\d+$/.test(String(r.time)) ? Number(r.time)
      : Date.parse(String(r.time).replace(' ', 'T') + 'Z') - (this.clockOffset ?? 0) * 60_000; // "yyyy-MM-dd HH:mm:ss" on the terminal's clock
    if (!Number.isFinite(t)) return undefined;
    this.learnClock(r.path, t);
    const pid = String(r.personId ?? ''), card = String(r.idcardNum ?? ''), type = String(r.type ?? '');
    if (!pid && !card) return undefined; // records with nobody attached (model 5 on the tested unit; meaning not yet confirmed)
    const stranger = !pid || pid === 'STRANGERBABY';
    const passed = typeof r.isPass === 'boolean' ? r.isPass : type ? /^0$|_0$/.test(type) : true;
    const granted = !stranger && passed;
    // model: 0 = face, 3 = card (seen on a real terminal). Other values (PIN, button…) are not yet known, so they are not labelled as a face.
    const cred: CredentialType | undefined = r.qrCode ? 'qr' : (r.model === 3 || card || /^card/i.test(type)) ? 'card' : (r.model === 0 || r.model === undefined || r.path) ? 'face' : undefined;
    return {
      deviceId: '', deviceEventId: String(r.id ?? `${t}-${pid}`), time: new Date(t).toISOString(),
      type: granted ? 'access_granted' : 'access_denied',
      userId: stranger ? undefined : fromDeviceId(pid), credentialType: cred,
      cardNumber: stranger && card ? card : undefined,
      reason: granted ? undefined : stranger ? (cred === 'card' ? 'unknown card' : 'not recognised') : `refused by terminal (code ${type || '?'})`,
    };
  }

  /** Photo paths look like ".../2026-12-10/23/230622_161_NAME.jpg" in the terminal's wall-clock time; compare with the record's true time. */
  private learnClock(path: unknown, trueMs: number) {
    if (this.clockFixed || typeof path !== 'string') return;
    if (trueMs < this.clockSince || trueMs < this.learntFrom) return;    // made before the clock was set, or older than what we already learnt from
    const m = path.match(/(\d{4}-\d{2}-\d{2})\/\d{2}\/(\d{2})(\d{2})(\d{2})_/);
    if (!m) return;
    const off = Math.round((Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) - trueMs) / 900_000) * 15; // zones are multiples of 15 minutes
    if (Math.abs(off) <= 14 * 60) { this.clockOffset = off; this.clockConfirmed = true; this.learntFrom = trueMs; }
  }
  /** The terminal's wall clock relative to UTC, in minutes, once known. */
  get clockOffsetMinutes() { return this.clockOffset; }
}

const MAX_FACES = 3, PAGE = 100, MAX_PAGES = 100;
/** The terminal accepts only letters and digits in a person id, so the dashes of our ids are dropped on the way in… */
export const toDeviceId = (id: string) => id.replace(/[^A-Za-z0-9]/g, '');
/** …and restored on the way out. */
export const fromDeviceId = (id: string) => /^[0-9a-f]{32}$/.test(id) ? `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}` : id;
const APP_FACE = 'app';
const faceIdOf = (img: string) => APP_FACE + createHash('sha1').update(img).digest('hex').slice(0, 29);
