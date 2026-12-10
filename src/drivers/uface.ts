import { createHash } from 'node:crypto';
import type { AccessEvent, Capabilities, CredentialType, Device, DeviceInfo, DeviceUser } from '../types.ts';
import type { DeviceDriver } from './driver.ts';

/**
 * Uni-Ubi uFace terminals (Uface 5 / CV500 / DV300 families), LAN HTTP interface on port 8090.
 *
 * Endpoint and parameter names come from the vendor's UniversalOfflineSDK. The response envelope
 * ({ success, result, data, msg }) and the record fields are written from the published behaviour of
 * that interface and have NOT yet been run against a physical terminal: see README "uFace driver".
 * Parsing is deliberately tolerant so a firmware variation degrades to an error message, not bad data.
 *
 * Device options: { password: string, tzOffsetMinutes?: number (default 120), timeoutMs?: number, records?: 'findRecords' | 'newFindRecords' }
 */
export class UfaceDriver implements DeviceDriver {
  readonly vendor = 'uface';
  private base = '';
  private pass = '';
  private tz = 120;
  private timeoutMs = 8000;
  private recordsPath = 'findRecords';
  private connected = false;
  private verbs = new Map<string, 'GET' | 'POST'>();

  capabilities(): Capabilities {
    return {
      credentials: ['face', 'card'], maxCardsPerUser: 1,
      // The terminal has per-person daily time windows but no weekly schedules or groups, so the core's schedules are not pushed.
      accessGroups: false, schedules: false, antiPassback: false,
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
    if (typeof o.tzOffsetMinutes === 'number') this.tz = o.tzOffsetMinutes;
    if (typeof o.timeoutMs === 'number') this.timeoutMs = o.timeoutMs;
    if (o.records === 'newFindRecords') this.recordsPath = 'newFindRecords';
    await this.call('POST', 'getDeviceKey', {}); // proves the address and the password
    this.connected = true;
  }
  async disconnect() { this.connected = false; }
  isConnected() { return this.connected; }

  /** One request. The password never appears in an error message. */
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
    return { serial: typeof key === 'string' ? key : undefined };
  }

  private async exists(id: string): Promise<boolean> {
    let d: any;
    try { d = await this.call('GET', 'person/find', { id }); }
    catch (e: any) {
      // Real firmware answers a lookup of an unknown person with a refusal ("Staff ID does not exist, please call staff registration interface first").
      if (e?.refused && /not exist|registration interface/i.test(e.message)) return false;
      throw e;
    }
    return Array.isArray(d) ? d.some(p => p && String(p.id) === id) : !!(d && d.id);
  }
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
    const person = { id, name: u.name, idcardNum: u.cards[0] ?? '' };
    await this.call('POST', (await this.exists(id)) ? 'person/update' : 'person/create', { person: JSON.stringify(person) });
    // Faces are registration photos (base64 JPEG). The id is derived from the image, so an unchanged photo is never sent twice.
    const want = new Map(u.templates.filter(t => t.type === 'face').slice(0, MAX_FACES).map(t => [faceIdOf(t.data), t.data]));
    const have = await this.faceIds(id);
    for (const f of have) if (!want.has(f)) await this.call('POST', 'face/delete', { faceId: f });
    for (const [faceId, imgBase64] of want) if (!have.includes(faceId)) await this.call('POST', 'face/create', { personId: id, faceId, imgBase64 });
  }

  async deleteUser(userId: string) {
    const id = toDeviceId(userId);
    if (await this.exists(id)) await this.call('POST', 'person/delete', { id }); // removes the person's photos as well
  }

  async listUserIds(): Promise<string[]> {
    const d = await this.call('GET', 'person/find', { id: '-1' });
    return (Array.isArray(d) ? d : []).map(p => fromDeviceId(String(p?.id ?? ''))).filter(Boolean);
  }

  async openDoor() { await this.call('POST', 'device/openDoorControl', { type: '1' }); }

  onEvent() { return () => {}; }

  /** Recognition records since a moment (ISO). The terminal filters on its own local clock, hence the offset. */
  async pullLogs(since: string): Promise<AccessEvent[]> {
    const local = (ms: number) => new Date(ms + this.tz * 60_000).toISOString().slice(0, 19).replace('T', ' ');
    const out: AccessEvent[] = [];
    for (let index = 0; index < MAX_PAGES; index++) {
      const d = await this.call('GET', this.recordsPath, {
        personId: '-1', length: String(PAGE), index: String(index),
        startTime: local(Date.parse(since)), endTime: local(Date.now() + 86_400_000),
      });
      const records: any[] = Array.isArray(d?.records) ? d.records : Array.isArray(d) ? d : [];
      for (const r of records) { const e = this.toEvent(r); if (e) out.push(e); }
      if (records.length < PAGE) break;
    }
    return out;
  }

  private toEvent(r: any): AccessEvent | undefined {
    if (!r || typeof r !== 'object') return undefined;
    const t = typeof r.time === 'number' ? r.time : /^\d+$/.test(String(r.time)) ? Number(r.time)
      : Date.parse(String(r.time).replace(' ', 'T') + 'Z') - this.tz * 60_000; // "yyyy-MM-dd HH:mm:ss" on the terminal's clock
    if (!Number.isFinite(t)) return undefined;
    const pid = String(r.personId ?? ''), type = String(r.type ?? '');
    const stranger = !pid || pid === 'STRANGERBABY';
    const granted = !stranger && (type ? /_0$/.test(type) : true);
    const cred: CredentialType = /^card/i.test(type) ? 'card' : 'face';
    return {
      deviceId: '', deviceEventId: String(r.id ?? `${t}-${pid}`), time: new Date(t).toISOString(),
      type: granted ? 'access_granted' : 'access_denied',
      userId: stranger ? undefined : fromDeviceId(pid), credentialType: cred,
      reason: granted ? undefined : stranger ? 'not recognised' : `refused by terminal (${type || 'no code'})`,
    };
  }
}

const MAX_FACES = 3, PAGE = 200, MAX_PAGES = 50;
/** The terminal accepts only letters and digits in a person id, so the dashes of our ids are dropped on the way in… */
export const toDeviceId = (id: string) => id.replace(/[^A-Za-z0-9]/g, '');
/** …and restored on the way out. */
export const fromDeviceId = (id: string) => /^[0-9a-f]{32}$/.test(id) ? `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}` : id;
const faceIdOf = (img: string) => createHash('sha1').update(img).digest('hex').slice(0, 32);
