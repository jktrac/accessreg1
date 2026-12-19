import net from 'node:net';
import type { AccessEvent, Capabilities, CredentialType, Device, DeviceInfo, DeviceUser, DeviceUserSummary } from '../types.ts';
import type { DeviceDriver } from './driver.ts';
import { zoneOffsetMinutes } from '../time.ts';
import { cardAsVirdi, virdiToDecimal } from '../cards.ts';

/**
 * VIRDI / UNION terminals (UBio-X Face Pro first), talking the terminals' own protocol.
 *
 * A VIRDI terminal is not called: it calls its server, on TCP port 9870, and keeps that connection open. So this file has
 * two parts: a hub that listens for terminals, and a driver per terminal that works through the terminal's open connection.
 * On the terminal, "server IP" is set to this computer. A terminal has one server: while it points here it is not in UNIS.
 *
 * STAGE 1: sign-on, clock, model and firmware, live events, door open.
 * STAGE 2: people and their cards are sent to the terminal, by user number, and removed from it. Faces, fingerprints and PINs
 * are not sent yet. A user who was already on the terminal (enrolled there, or by UNIS) is never overwritten or removed: the
 * terminal may hold fingerprints and faces for them that this system has no copy of.
 *
 * The message layout was read from two captures of one UBio-X Face Pro (firmware 61.01-070.00) talking to UNIS, Dec 2026.
 * Nothing here has run against a real terminal yet. Messages are plain: no encryption and no password. Anything that
 * can reach the port can claim to be a terminal, so only terminals on file are accepted, by terminal ID and hardware (MAC)
 * address, and the terminal network should be a trusted one.
 *
 * A message is a 32-byte header and a body:
 *   0 magic 0x21 · 1 command · 2-3 flag · 4-7 terminal ID · 8-11 user ID · 12-15 record number or count · 16-23 command fields
 *   24-27 result code in ASCII ("0000") · 28-29 body length · 30 low byte of the sum of bytes 0-29 · 31 low byte of the sum of the body
 * A 0x7e magic marks a large message (length in 28-31, no check bytes); stage 1 only steps over those.
 *
 * Device options: { terminalId: number, mac?: string }. A MAC left empty is taken from the first sign-on and then insisted on.
 */
const HDR = 32, REC = 72, PORT = 9870, QUIET_MS = 45_000, POLL_MS = 40_000, MAX_BODY = 8_000_000, MAX_WAITING = 50;
const CMD = { signOn: 0x01, time: 0x09, alive: 0x0a, door: 0x0c, event: 0x13, poll: 0x16, askCard: 0x1b, version: 0x21, users: 0x27 } as const;
/** How a person identified themselves, as the terminal numbers it (UCSAPI_AUTH_TYPE in the vendor's SDK). */
const METHOD: Record<number, CredentialType> = { 0: 'fingerprint', 1: 'fingerprint', 2: 'fingerprint', 3: 'card', 4: 'pin', 5: 'face', 6: 'face' };
const sum = (b: Uint8Array, from = 0, to = b.length) => { let s = 0; for (let i = from; i < to; i++) s += b[i]; return s & 0xff; };
export const tidyMac = (v: unknown): string | undefined => { const hex = String(v ?? '').replace(/[^0-9a-fA-F]/g, '').toUpperCase(); return hex.length === 12 ? hex.match(/../g)!.join(':') : undefined; };

/** Build one message as the server sends it. */
export function frame(cmd: number, o: { flag?: number; term: number; user?: number; n?: number; fields?: number[] | Uint8Array; code?: string }, body: Uint8Array = new Uint8Array(0)): Buffer {
  const h = Buffer.alloc(HDR); h[0] = 0x21; h[1] = cmd; h.writeUInt16LE(o.flag ?? 0, 2); h.writeUInt32LE(o.term >>> 0, 4); h.writeUInt32LE((o.user ?? 0) >>> 0, 8); h.writeUInt32LE((o.n ?? 0) >>> 0, 12);
  Buffer.from(o.fields ?? []).copy(h, 16, 0, 8); h.write(o.code ?? '0000', 24, 4, 'latin1'); h.writeUInt16LE(body.length, 28); h[30] = sum(h, 0, 30); h[31] = sum(body);
  return Buffer.concat([h, body]);
}
/** The date and time as the terminal writes it: year (2 bytes), month, day, hour, minute, second. `ms` is already the terminal's wall clock. */
const stamp = (ms: number) => { const d = new Date(ms); return [d.getUTCFullYear() & 0xff, d.getUTCFullYear() >> 8, d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()]; };

/**
 * A user with one card, as UNIS sends it: number, how they identify (0x48: by card, found by 1:N), two dates, a masked password,
 * the name, the number again as text, and four flag bytes; then the card as a block (type 2, 24 bytes of text).
 */
export function userRecord(no: number, name: string, card: string, wallMs: number): Buffer {
  const b = Buffer.alloc(REC + 27), d = stamp(wallMs).slice(0, 4);
  b.writeUInt32LE(no, 0); b[4] = 0x48; Buffer.from([...d, ...d]).copy(b, 8); b.fill(0x2a, 16, 20);
  b.write(name.normalize('NFD').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 15).trim(), 20, 'latin1'); b.write(String(no), 36, 'latin1');
  b[64] = 6; b[66] = 1; b[72] = 2; b.writeUInt16LE(24, 73); b.write(card, 75, 'latin1');
  return b;
}

interface Session { sock: net.Socket; buf: Buffer; term?: number; mac?: string; ip: string; model?: string; since: number; seen: number; owner?: VirdiDriver; waiting: { cmd: number; done: (h: Buffer, body: Buffer) => void; fail: (e: Error) => void; timer: NodeJS.Timeout }[] }

/** Listens for VIRDI terminals and hands each connection to the driver of the terminal it belongs to. One per process. */
export class VirdiHub {
  private server?: net.Server;
  private sessions = new Set<Session>();
  private drivers = new Set<VirdiDriver>();
  private timer?: NodeJS.Timeout;
  port = PORT;
  /** Why the listener is not running, when it could not start (the port is in use, say). */ problem?: string;
  /** The clock. Tests set it. */ now: () => number = () => Date.now();
  /** Called when a terminal's hardware address is seen for the first time, so that it can be put on file. */
  onLearn?: (device: Device, mac: string) => void;
  /** Which people this system put on a terminal, and under which number: kept so they can be removed later, and so nobody else's user is touched. Start-up points these at the database. */
  load: (device: Device) => Record<string, number> = () => ({});
  save: (device: Device, sent: Record<string, number>) => void = () => {};

  /** Start listening, once. Asked for by the first VIRDI terminal on file. */
  start(port = this.port): Promise<void> {
    if (this.server) return Promise.resolve();
    this.port = port;
    return new Promise(done => {
      const srv = net.createServer(sock => this.accept(sock));
      srv.on('error', e => { this.problem = `TracRegisterOne cannot listen for VIRDI terminals on port ${port}: ${(e as any).code === 'EADDRINUSE' ? 'another program (UNIS?) is using that port on this computer' : e.message}`; if (this.server === srv) this.server = undefined; done(); });
      srv.listen(port, () => { this.problem = undefined; const a = srv.address(); if (a && typeof a === 'object') this.port = a.port; done(); });
      srv.unref(); this.server = srv;
      this.timer = setInterval(() => this.tick(), 5_000); this.timer.unref();
    });
  }
  async stop() { clearInterval(this.timer); for (const s of this.sessions) s.sock.destroy(); this.sessions.clear(); await new Promise<void>(r => this.server ? this.server.close(() => r()) : r()); this.server = undefined; }

  private accept(sock: net.Socket) {
    if (this.sessions.size >= 2000) return void sock.destroy();
    const s: Session = { sock, buf: Buffer.alloc(0), ip: (sock.remoteAddress ?? '').replace(/^::ffff:/, ''), since: this.now(), seen: this.now(), waiting: [] };
    this.sessions.add(s); sock.setNoDelay(true);
    sock.on('data', d => { try { this.read(s, d); } catch (e) { console.error('virdi: bad message from', s.ip, e instanceof Error ? e.message : e); sock.destroy(); } });
    sock.on('error', () => { /* close follows */ });
    sock.on('close', () => { this.sessions.delete(s); for (const w of s.waiting) { clearTimeout(w.timer); w.fail(new Error('VIRDI: the terminal went offline')); } s.waiting = []; });
  }
  private read(s: Session, d: Buffer) {
    s.buf = s.buf.length ? Buffer.concat([s.buf, d]) : d; s.seen = this.now();
    for (;;) {
      if (s.buf.length < HDR) return;
      const magic = s.buf[0]; if (magic !== 0x21 && magic !== 0x7e) throw new Error('not a VIRDI message');
      const len = magic === 0x7e ? s.buf.readUInt32LE(28) : s.buf.readUInt16LE(28); if (len > MAX_BODY) throw new Error('message too large');
      if (s.buf.length < HDR + len) return;
      const h = s.buf.subarray(0, HDR), body = s.buf.subarray(HDR, HDR + len); s.buf = s.buf.subarray(HDR + len);
      if (magic === 0x21) this.handle(s, Buffer.from(h), Buffer.from(body));
    }
  }
  private handle(s: Session, h: Buffer, body: Buffer) {
    const cmd = h[1], term = h.readUInt32LE(4);
    if (cmd === CMD.signOn) return this.signOn(s, h, body);
    if (s.term === undefined) throw new Error('a message before sign-on');
    if (cmd === CMD.alive) return void s.sock.write(Buffer.concat([h, body]));                       // the server answers a keep-alive with the same bytes
    if (cmd === CMD.time) {                                                                          // "what time is it?": the answer sets the terminal's clock
      return void s.sock.write(frame(CMD.time, { term, fields: [...stamp(this.now() + (s.owner?.offsetMinutes() ?? -new Date(this.now()).getTimezoneOffset()) * 60_000), 1] }));
    }
    if (cmd === CMD.version && body.length) { s.model = body.toString('latin1').replace(/[^\x20-\x7e]/g, '').replace(/\/+$/, '').trim().slice(0, 80); return; }
    if (cmd === CMD.askCard) {                                                                       // a card the terminal does not know: stage 1 always says no, as UNIS does for a card not on file
      const off = s.owner?.offsetMinutes() ?? -new Date(this.now()).getTimezoneOffset();
      return void s.sock.write(frame(CMD.askCard, { term, user: 0xffffffff, fields: [1, 0, 0, 3], code: '3004' }, Buffer.from([...stamp(this.now() + off * 60_000), 0xff])));
    }
    if (cmd === CMD.event) {
      if (!s.owner) return;                                                                          // not ours to take: left with the terminal, unacknowledged
      s.owner.event(h, body);
      const ack = Buffer.from(h); ack.writeUInt16LE(0, 28); ack[30] = sum(ack, 0, 30); ack[31] = 0; return void s.sock.write(ack);
    }
    const i = s.waiting.findIndex(w => w.cmd === cmd); if (i >= 0) { const [w] = s.waiting.splice(i, 1); clearTimeout(w.timer); w.done(h, body); }
  }
  private signOn(s: Session, h: Buffer, body: Buffer) {
    const term = h.readUInt32LE(4), mac = body.length >= 7 ? tidyMac(body.subarray(1, 7).toString('hex')) : undefined;
    s.term = term; s.mac = mac;
    for (const o of this.sessions) if (o !== s && o.term === term && o.mac === mac) o.sock.destroy();   // the terminal restarted: its old connection is dead
    const reply = Buffer.from(h); reply.writeUInt32LE(10, 12); reply.fill(0, 16, 24); reply[16] = 3; reply[17] = 7; reply.writeUInt16LE(0, 28); reply[30] = sum(reply, 0, 30); reply[31] = 0;
    s.sock.write(reply); s.sock.write(frame(CMD.version, { term }));
    this.match(s);
  }
  /** Give a signed-on terminal to its driver, or refuse it. A terminal nobody has on file yet is kept waiting, answered but not used. */
  private match(s: Session) {
    if (s.owner || s.term === undefined) return;
    const cands = [...this.drivers].filter(d => d.terminalId === s.term), exact = cands.filter(d => d.mac && d.mac === s.mac), open = cands.filter(d => !d.mac);
    const pick = exact.length === 1 ? exact[0] : !exact.length && open.length === 1 && cands.length === 1 ? open[0] : undefined;
    if (!pick) {
      if (cands.length === 1 && cands[0].mac) { cands[0].refused(s.ip, s.mac); s.sock.destroy(); }
      else if (cands.length > 1) { for (const c of cands) c.note = `More than one terminal on file has terminal ID ${s.term}. Give each its hardware (MAC) address so that they can be told apart.`; }
      else if ([...this.sessions].filter(x => !x.owner).length > MAX_WAITING) s.sock.destroy();
      return;
    }
    if (!pick.mac && s.mac) { pick.mac = s.mac; try { this.onLearn?.(pick.device!, s.mac); } catch (e) { console.error('virdi: could not save the hardware address', e); } }
    const old = pick.session; pick.session = s; s.owner = pick; pick.note = undefined; if (old && old !== s) old.sock.destroy();
  }
  private tick() {
    const now = this.now();
    for (const s of this.sessions) {
      if (now - s.seen > QUIET_MS) { s.sock.destroy(); continue; }                                    // a terminal sends a keep-alive every 10 seconds
      if (s.owner && now - (s.owner.polled ?? 0) >= POLL_MS) { s.owner.polled = now; s.sock.write(frame(CMD.poll, { term: s.term!, fields: [1] })); }
    }
  }
  claim(d: VirdiDriver) { this.drivers.add(d); for (const s of this.sessions) this.match(s); }
  release(d: VirdiDriver) { this.drivers.delete(d); if (d.session) { d.session.owner = undefined; d.session.sock.destroy(); d.session = undefined; } }
  /** Send a message to a terminal and wait for its answer to the same command. */
  ask(s: Session, cmd: number, msg: Buffer, ms = 4000): Promise<{ h: Buffer; body: Buffer }> {
    return new Promise((done, fail) => {
      if (s.sock.destroyed) return fail(new Error('VIRDI: the terminal is offline'));
      const w = { cmd, done: (h: Buffer, body: Buffer) => done({ h, body }), fail, timer: setTimeout(() => { s.waiting = s.waiting.filter(x => x !== w); fail(new Error('VIRDI: the terminal did not answer')); }, ms) };
      s.waiting.push(w); s.sock.write(msg);
    });
  }
  /** Terminals that are connected but belong to no terminal on file: shown so that they can be added. */
  strangers() { return [...this.sessions].filter(s => !s.owner && s.term !== undefined).map(s => ({ terminalId: s.term!, mac: s.mac, ip: s.ip, model: s.model })); }
}
/** The listener every VIRDI terminal on this server shares. */
export const virdiHub = new VirdiHub();

export class VirdiDriver implements DeviceDriver {
  readonly vendor = 'virdi';
  private hub: VirdiHub;
  private cbs = new Set<(e: AccessEvent) => void>();
  private held: AccessEvent[] = [];
  private zone?: string;
  device?: Device; terminalId = 0; mac?: string; session?: Session; polled?: number;
  /** Something the operator should know about this terminal. */ note?: string;
  constructor(hub: VirdiHub = virdiHub) { this.hub = hub; }

  capabilities(): Capabilities {
    return { credentials: ['card'], maxCardsPerUser: 1, accessGroups: false, schedules: false, antiPassback: false, remoteDoorOpen: true, realtimeEvents: true, logPull: false, userValidity: false };
  }
  /** Minutes the terminal's wall clock is ahead of UTC: the zone set for it, else this server's own. */
  offsetMinutes(): number { try { if (this.zone) return zoneOffsetMinutes(this.zone, new Date(this.hub.now())); } catch { /* fall through */ } return -new Date(this.hub.now()).getTimezoneOffset(); }

  async connect(device: Device) {
    const o = (device.options ?? {}) as Record<string, unknown>, id = Number(o.terminalId);
    if (!Number.isInteger(id) || id < 1 || id > 99_999_999) throw new Error('VIRDI: the terminal ID is not set (1 to 99999999, as set on the terminal)');
    this.device = device; this.terminalId = id; this.mac = tidyMac(o.mac) ?? this.mac; this.zone = device.timeZone;
    await this.hub.start(); if (this.hub.problem) throw new Error(this.hub.problem);
    this.hub.claim(this);
    if (!this.isConnected()) throw new Error(this.note ?? `The terminal has not connected. On the terminal, set the server IP to this computer's address, the port to ${this.hub.port} and the terminal ID to ${id}.`);
  }
  async disconnect() { this.flush(); this.hub.release(this); }
  isConnected() { return !!this.session && !this.session.sock.destroyed; }
  private live(): Session { if (!this.isConnected()) throw new Error('VIRDI: the terminal is offline'); return this.session!; }

  async info(): Promise<DeviceInfo> {
    const s = this.live(); let userCount: number | undefined;
    try { userCount = (await this.hub.ask(s, CMD.users, frame(CMD.users, { flag: 1, term: this.terminalId, fields: [3] }))).h.readUInt32LE(12); } catch { /* shown without a count */ }
    return { firmware: s.model, serial: s.mac, userCount, issues: this.note ? [this.note] : undefined, notes: ['People are sent to this terminal with their card. Faces, fingerprints and PINs are not sent yet, and users already enrolled at the terminal are left as they are.'] };
  }
  // ---- people. The terminal knows a person by a number of up to 8 digits: the person's user number.
  private sent?: Map<string, number>; private saving?: NodeJS.Timeout;
  private mine(): Map<string, number> { return this.sent ??= new Map(Object.entries(this.device ? this.hub.load(this.device) : {})); }
  private keep() { if (this.saving || !this.device) return; this.saving = setTimeout(() => { this.saving = undefined; this.flush(); }, 1500); this.saving.unref(); }
  /** Write down now which people this system has put on the terminal. */
  flush() { clearTimeout(this.saving); this.saving = undefined; if (this.device && this.sent) this.hub.save(this.device, Object.fromEntries(this.sent)); }
  private there?: { at: number; users: Map<number, string> };
  /** Everyone the terminal holds: number and name. Asked at most every 20 seconds; our own changes are applied to the copy. */
  private async onTerminal(): Promise<Map<number, string>> {
    if (this.there && this.hub.now() - this.there.at < 20_000) return this.there.users;
    const s = this.live(), n = (await this.hub.ask(s, CMD.users, frame(CMD.users, { flag: 1, term: this.terminalId, fields: [3] }))).h.readUInt32LE(12), users = new Map<number, string>();
    if (n) {
      const { body } = await this.hub.ask(s, CMD.users, frame(CMD.users, { flag: 1, term: this.terminalId, n, fields: [4] }), 15_000);
      if (body.length !== n * REC) throw new Error(`VIRDI: the terminal holds ${n} users and its list came back in a form this version cannot read (${body.length} bytes)`);
      for (let p = 0; p < body.length; p += REC) users.set(body.readUInt32LE(p), body.subarray(p + 20, p + 36).toString('latin1').replace(/\0.*$/s, '').trim());
    }
    this.there = { at: this.hub.now(), users }; return users;
  }
  private async say(user: number, op: number, body?: Buffer) {
    const { h } = await this.hub.ask(this.live(), CMD.users, frame(CMD.users, { flag: 1, term: this.terminalId, user, fields: [op, op === 1 ? 1 : 0] }, body), 8000), code = h.toString('latin1', 24, 28);
    if (code !== '0000') throw new Error(`VIRDI: the terminal refused to ${op === 1 ? 'take' : 'remove'} user ${user} (code ${code})`);
  }
  private async remove(personId: string, no: number) { await this.say(no, 2); this.mine().delete(personId); this.there?.users.delete(no); this.keep(); }

  async upsertUser(u: DeviceUser): Promise<void | { warnings: string[] }> {
    const no = Number(u.userNo), was = this.mine().get(u.userId);
    if (!u.userNo || !Number.isInteger(no) || no < 1 || no > 99_999_999) throw new Error('VIRDI: this person needs a user number of 1 to 8 digits; that is the number the terminal knows them by');
    if (was !== undefined && was !== no) await this.remove(u.userId, was);                          // their user number was changed
    const typed = (u.cards[0] ?? '').replace(/[\s:-]/g, '').toUpperCase(), card = typed ? cardAsVirdi(typed) ?? typed : '';   // on file as a decimal number (the Uni-Ubi way); this terminal wants it its own way
    if (card && !/^[0-9A-Z]{1,24}$/.test(card)) throw new Error('VIRDI: the card number must be letters and digits, 24 at most');
    if (u.blocked || !card) {                                                                        // nothing to let them in by: they are not on the terminal
      if (this.mine().has(u.userId)) await this.remove(u.userId, no);
      return u.blocked ? undefined : { warnings: ['Not on this terminal: the person has no card, and faces, fingerprints and PINs are not sent to VIRDI terminals yet.'] };
    }
    if (!this.mine().has(u.userId) && (await this.onTerminal()).has(no)) return { warnings: [`User ${no} was already on this terminal, enrolled there or by another system, and is left as it is. Their card on file here was not sent.`] };
    await this.say(no, 1, userRecord(no, u.name, card, this.hub.now() + this.offsetMinutes() * 60_000));
    this.mine().set(u.userId, no); this.there?.users.set(no, u.name); this.keep();
  }
  /** Remove a person this system put on the terminal. Anyone else's user is not touched. */
  async deleteUser(personId: string) { const no = this.mine().get(personId); if (no !== undefined) await this.remove(personId, no); }
  private back() { return new Map([...this.mine()].map(([id, no]) => [no, id])); }
  async listUserIds() { const back = this.back(); return [...(await this.onTerminal()).keys()].map(no => back.get(no) ?? String(no)); }
  async listUsers(): Promise<DeviceUserSummary[]> { const back = this.back(); return [...(await this.onTerminal())].map(([no, name]) => ({ userId: back.get(no) ?? String(no), name: name || undefined, cards: [] })); }
  /** The terminal asks for the time when it signs on and is answered in this zone. Nothing can be pushed to it, so its connection is closed: it signs on again and asks. */
  async setClock(timeZone: string) { zoneOffsetMinutes(timeZone); this.zone = timeZone; this.session?.sock.destroy(); }

  async openDoor() {
    const { h } = await this.hub.ask(this.live(), CMD.door, frame(CMD.door, { flag: 1, term: this.terminalId }));
    if (h.toString('latin1', 24, 28) !== '0000') throw new Error(`VIRDI: the terminal refused to open the door (code ${h.toString('latin1', 24, 28)})`);
  }

  onEvent(cb: (e: AccessEvent) => void) { this.cbs.add(cb); for (const e of this.held.splice(0)) cb(e); return () => this.cbs.delete(cb); }
  private emit(e: AccessEvent) { if (this.cbs.size) this.cbs.forEach(cb => cb(e)); else if (this.held.length < 2000) this.held.push(e); }
  /** A transaction from the terminal. Its snapshot photo is not kept. */
  event(h: Buffer, body: Buffer) {
    if (body.length < 48) return;
    const user = body.readInt32LE(0), y = body.readUInt16LE(4), wall = Date.UTC(y, body[6] - 1, body[7], body[8], body[9], body[10]);
    if (!(y > 2000 && y < 2100) || Number.isNaN(wall)) return;
    const time = new Date(wall - this.offsetMinutes() * 60_000).toISOString(), ok = body[14] === 0, method = METHOD[body[13]];
    const card = body.subarray(16, 48).toString('latin1').replace(/\0.*$/s, '').replace(/[^0-9A-Za-z]/g, '');
    this.emit({ deviceId: this.device?.id ?? '', deviceEventId: `v${h.readUInt32LE(12)}-${wall / 1000}`, time, type: ok ? 'access_granted' : 'access_denied', userId: user > 0 ? String(user) : undefined, credentialType: method,
      reason: ok ? undefined : user > 0 ? 'refused by the terminal' : method === 'card' ? 'unknown card' : 'not recognised', cardNumber: !ok && user <= 0 && card ? virdiToDecimal(card) : undefined });
  }
  /** A terminal claimed this terminal's ID with another hardware address. */
  refused(ip: string, mac?: string) {
    this.note = `A terminal with ID ${this.terminalId} tried to connect from ${ip} with hardware address ${mac ?? '(none)'}, which is not the one on file (${this.mac}). It was refused. If the terminal was replaced, clear the address on file.`;
    const now = this.hub.now(); this.emit({ deviceId: this.device?.id ?? '', deviceEventId: `mac-${Math.floor(now / 600_000)}`, time: new Date(now).toISOString(), type: 'tamper', reason: 'a terminal with another hardware address used this terminal ID' });
  }
}
