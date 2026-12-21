import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService, virdiOptions } from '../src/service.ts';
import { DriverRegistry } from '../src/drivers/driver.ts';
import { LocalDriverHost } from '../src/drivers/host.ts';
import { VirdiDriver, VirdiHub, frame, tidyMac, userRecord } from '../src/drivers/virdi.ts';
import type { AccessEvent } from '../src/types.ts';
import { cardAsDecimal, cardAsVirdi, virdiToDecimal } from '../src/cards.ts';

// The bytes below are what one UBio-X Face Pro and UNIS sent each other (two captures, Dec 2026), so the driver is held to
// answering a terminal exactly as UNIS does. The hardware address, card numbers and photo are made up.
const T = 'acme', hex = (s: string) => Buffer.from(s.replace(/\s+/g, ''), 'hex');
const sum = (b: Buffer, a = 0, z = b.length) => { let s = 0; for (let i = a; i < z; i++) s += b[i]; return s & 0xff; };
/** A message as the terminal builds it: a captured header with a body put on. */
const withBody = (header: string, body: Buffer) => { const h = hex(header); h.writeUInt16LE(body.length, 28); h[30] = sum(h, 0, 30); h[31] = sum(body); return Buffer.concat([h, body]); };
const SIGN_ON = (mac: string) => { const b = Buffer.alloc(128); b[0] = 0; hex(mac.replace(/:/g, '')).copy(b, 1); b[7] = 0xbb; b[9] = 1; b[10] = 1; b[13] = 1; return Buffer.concat([hex('21010000010000008000a8c00000000000020101030700003030303080000000'), b]); };
const EVENT = (recNo: number, user: number, time: number[], method: number, result: number, card = '') => {
  const b = Buffer.alloc(72 + 4); b.writeInt32LE(user, 0); b.writeUInt16LE(2026, 4); b[6] = 12; b[7] = 14; b[8] = time[0]; b[9] = time[1]; b[10] = time[2]; b[11] = 0x10; b[12] = 3; b[13] = method; b[14] = result;
  b.write(card, 16, 'latin1'); b.write('jpg', 64, 'latin1'); b.writeUInt32LE(4, 68); hex('ffd8ffd9').copy(b, 72);
  const h = hex('2113000001000000000000009b0300000000000100000000303030300000 0000'); h.writeUInt32LE(recNo, 12); return withBody(h.toString('hex'), b);
};
/** A stand-in for the terminal: connects, sends what it is told, and collects what comes back. */
class Terminal {
  sock!: net.Socket; got = Buffer.alloc(0); closed = false;
  async open(port: number) { this.sock = net.connect(port, '127.0.0.1'); this.sock.on('data', d => { this.got = Buffer.concat([this.got, d]); }); this.sock.on('close', () => { this.closed = true; }); this.sock.on('error', () => {}); await new Promise(r => this.sock.once('connect', r)); return this; }
  send(b: Buffer) { this.sock.write(b); }
  /** Wait for exactly these many bytes and take them. */
  async take(n: number): Promise<string> { for (let i = 0; i < 200 && this.got.length < n; i++) await new Promise(r => setTimeout(r, 5)); assert.ok(this.got.length >= n, `expected ${n} bytes from the server, got ${this.got.length}`); const out = this.got.subarray(0, n); this.got = this.got.subarray(n); return out.toString('hex'); }
}
const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(f(), 'timed out'); };

test('VIRDI: message check bytes, hardware addresses and the settings a terminal needs', () => {
  assert.equal(frame(0x0c, { flag: 1, term: 1 }).toString('hex'), '210c01000100000000000000000000000000000000000000303030300000ef00');
  assert.equal(frame(0x27, { flag: 1, term: 1, fields: [3] }).toString('hex'), '2127010001000000000000000000000003000000000000003030303000000d00');
  assert.equal(tidyMac('00-02-65-aa-bb-cc'), '00:02:65:AA:BB:CC'); assert.equal(tidyMac('000265aabbcc'), '00:02:65:AA:BB:CC'); assert.equal(tidyMac('00:02:65'), undefined);
  assert.deepEqual(virdiOptions({ terminalId: '7', mac: '000265aabbcc', password: 'x' }), { terminalId: 7, mac: '00:02:65:AA:BB:CC' }); assert.deepEqual(virdiOptions({ terminalId: 7, mac: '' }), { terminalId: 7 });
  assert.throws(() => virdiOptions({}), /terminal ID/); assert.throws(() => virdiOptions({ terminalId: 0 }), /terminal ID/); assert.throws(() => virdiOptions({ terminalId: 1, mac: 'nonsense' }), /MAC/);
});

test('VIRDI: a terminal signs on, gets the time, reports events and opens its door, answered byte for byte as UNIS answers', async t => {
  const hub = new VirdiHub(); let clock = Date.parse('2026-12-14T12:37:27Z'); hub.now = () => clock;                       // 14:37:27 in South Africa
  const learnt: string[] = []; hub.onLearn = (d, mac) => { learnt.push(`${d.id} ${mac}`); const cur = store.listDevices(T).find(x => x.id === d.id)!; store.saveDevice({ ...cur, options: { ...cur.options, mac } }); };
  const registry = new DriverRegistry(); registry.register('virdi', () => new VirdiDriver(hub));
  const store = new Store(), svc = new AccessService(store, new LocalDriverHost(registry), [1]);
  await hub.start(0); t.after(() => hub.stop());
  const events: AccessEvent[] = []; svc.subscribe((_t, e) => events.push(e));
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Test', userNo: '1001' });
  svc.addDevice(T, { id: 'gate', name: 'Gate', vendor: 'virdi', host: '192.168.0.128', timeZone: 'Africa/Johannesburg', options: virdiOptions({ terminalId: 1 }) });
  const status = async () => (await svc.deviceStatuses(T, { fresh: true }))[0] as any;

  let st = await status(); assert.equal(st.online, false); assert.match(st.issues[0], /has not connected\. On the terminal, set the server IP .* terminal ID to 1/);

  // sign-on, the "what are you" question, and the time
  const term = await new Terminal().open(hub.port); term.send(SIGN_ON('00:02:65:AA:BB:CC'));
  assert.equal(await term.take(32), '21010000010000008000a8c00a0000000307000000000000303030300000df00');
  assert.equal(await term.take(32), '2121000001000000000000000000000000000000000000003030303000000300');
  term.send(hex('210900000100000000000000000000000000000000000000303030300000eb00'));
  assert.equal(await term.take(32), '21090000010000000000000000000000ea070c0e0e251b013030303000004500', 'the terminal\'s clock is set to 14:37:27, the time in its zone');
  term.send(withBody('2121000001000000000000000000000001010307000000003030303000000000', Buffer.from('UBio-X Face Pro 0.0.0-61.01-070.00//NFC9K-V1.5N/')));
  term.send(hex('210a00000100000000000000000000000002010000000000303030300000ef00'));
  assert.equal(await term.take(32), '210a00000100000000000000000000000002010000000000303030300000ef00', 'a keep-alive is echoed');

  // online, with its model, firmware, hardware address (now on file) and how many users it holds
  const asked = status(); assert.equal(await term.take(32), '2127010001000000000000000000000003000000000000003030303000000d00'); term.send(hex('2127010001000000000000000200000003000000000000003030303000000f00'));
  st = await asked; assert.equal(st.online, true); assert.equal(st.firmware, 'UBio-X Face Pro 0.0.0-61.01-070.00//NFC9K-V1.5N'); assert.equal(st.serial, '00:02:65:AA:BB:CC'); assert.equal(st.userCount, 2);
  assert.deepEqual(st.issues, []); assert.match(st.notes[0], /People are sent to this terminal with their card/);
  // a message left from while it was offline goes once it is online (this terminal has a live feed, not a log to read)
  svc.logErrors.set(`${T}/gate`, 'The terminal has not connected.'); const poll = svc.pollLogs(); const ask2 = status(); await term.take(32); term.send(hex('2127010001000000000000000200000003000000000000003030303000000f00')); await poll; assert.deepEqual((await ask2).issues, []);
  assert.deepEqual(learnt, ['gate 00:02:65:AA:BB:CC']); assert.equal((store.listDevices(T)[0].options as any).mac, '00:02:65:AA:BB:CC');

  // events: a known person by card, an unknown card, a fingerprint and a face
  term.send(EVENT(923, 1001, [14, 24, 8], 3, 0, '0A1B2C3D')); assert.equal(await term.take(32), '2113000001000000000000009b03000000000001000000003030303000009400', 'acknowledged as UNIS does');
  term.send(EVENT(924, -1, [14, 24, 10], 3, 1, 'FFEE0011')); await term.take(32); term.send(EVENT(925, 1002, [14, 25, 8], 0, 0)); await term.take(32); term.send(EVENT(926, 1002, [14, 25, 12], 5, 0)); await term.take(32);
  term.send(EVENT(923, 1001, [14, 24, 8], 3, 0, '0A1B2C3D')); await term.take(32);                                           // sent twice by the terminal: kept once
  await until(() => events.length >= 4); await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(events.map(e => [e.time, e.type, e.userId, e.credentialType, e.reason, e.cardNumber]), [
    ['2026-12-14T12:24:08.000Z', 'access_granted', ann.id, 'card', undefined, undefined],                                     // user number 1001 is Ann
    ['2026-12-14T12:24:10.000Z', 'access_denied', undefined, 'card', 'unknown card', '285273855'],     // the terminal said FFEE0011: kept as the decimal number, the form on file
    ['2026-12-14T12:25:08.000Z', 'access_granted', '1002', 'fingerprint', undefined, undefined],                             // nobody here has user number 1002
    ['2026-12-14T12:25:12.000Z', 'access_granted', '1002', 'face', undefined, undefined]]);
  // the snapshot is a JPEG of thousands of characters: no field of an event is anywhere near that long (looking for its first bytes, "ffd8", also matched a random event id now and then)
  assert.ok(events.every(e => e.deviceId === 'gate' && e.areaId === undefined && JSON.stringify(e).length < 600 && !/ffd8ff/i.test(JSON.stringify(e))), 'the snapshot is not kept');

  // a card the terminal does not know: refused, with the time, as UNIS does
  clock = Date.parse('2026-12-14T12:24:10Z'); term.send(withBody('211b000001000000ffffffff00000000000001030000000030303030 0000 0000', Buffer.from('FFEE0011')));
  assert.equal(await term.take(40), '211b000001000000ffffffff0000000001000003000000003330303408000c3a' + 'ea070c0e0e180aff');

  // door open
  const door = svc.openDoor(T, 'gate', 'boss'); assert.equal(await term.take(32), '210c01000100000000000000000000000000000000000000303030300000ef00'); term.send(hex('210c01000100000000000000000000000002010000000000303030300000f200')); await door;
  const stuck = svc.openDoor(T, 'gate', 'boss'); await term.take(32); term.send(hex('210c010001000000000000000000000000020100000000003330303400000000')); await assert.rejects(stuck, /refused to open the door \(code 3004\)/);

  // the server looks in on the terminal every 40 seconds
  clock += 40_000; (hub as any).tick(); assert.equal(await term.take(32), '211600000100000000000000000000000100000000000000303030300000f900');

  // another device claiming terminal ID 1 with a different hardware address is refused, and it is recorded
  const fake = await new Terminal().open(hub.port); fake.send(SIGN_ON('00:02:65:00:00:01')); await until(() => fake.closed);
  await until(() => events.some(e => e.type === 'tamper')); assert.equal(term.closed, false, 'the real terminal stays connected');
  const again = status(); await term.take(32); term.send(hex('2127010001000000000000000200000003000000000000003030303000000f00')); st = await again;
  assert.equal(st.online, true); assert.match(st.issues[0], /tried to connect from 127\.0\.0\.1 with hardware address 00:02:65:00:00:01, which is not the one on file \(00:02:65:AA:BB:CC\)\. It was refused/);

  // a terminal nobody has on file is answered but not used, and is listed so that it can be added
  const other = await new Terminal().open(hub.port); const so = SIGN_ON('00:02:65:00:00:09'); so.writeUInt32LE(7, 4); other.send(so); await other.take(64);
  other.send(EVENT(1, 5, [14, 0, 0], 3, 0)); await new Promise(r => setTimeout(r, 40)); assert.equal(other.got.length, 0, 'its events are not acknowledged, so they stay on the terminal');
  assert.deepEqual(hub.strangers().map(s => [s.terminalId, s.mac]), [[7, '00:02:65:00:00:09']]);

  // rubbish on the port is dropped; the terminal restarting replaces its old connection; switched off means offline
  const junk = await new Terminal().open(hub.port); junk.send(Buffer.from('GET / HTTP/1.1\r\n\r\n'.padEnd(40))); await until(() => junk.closed);
  const back = await new Terminal().open(hub.port); back.send(SIGN_ON('00:02:65:AA:BB:CC')); await back.take(64); await until(() => term.closed);
  back.sock.destroy(); await new Promise(r => setTimeout(r, 40)); st = await status(); assert.equal(st.online, false);
  for (const x of [fake, other, junk]) x.sock.destroy();
});

/** A terminal that keeps users: answers count, list, add and delete the way the captured terminal did. */
class UserTerminal extends Terminal {
  users = new Map<number, Buffer>(); log: string[] = []; refuse = false;
  async run(port: number, mac: string) {
    await this.open(port); let buf = Buffer.alloc(0);
    this.sock.removeAllListeners('data'); this.sock.on('data', d => { buf = Buffer.concat([buf, d]);
      while (buf.length >= 32 && buf.length >= 32 + buf.readUInt16LE(28)) { const h = Buffer.from(buf.subarray(0, 32)), body = Buffer.from(buf.subarray(32, 32 + h.readUInt16LE(28))); buf = buf.subarray(32 + body.length); this.on(h, body); } });
    this.send(SIGN_ON(mac)); return this;
  }
  private reply(h: Buffer, body = Buffer.alloc(0), n?: number, code = '0000') { const r = Buffer.from(h); if (n !== undefined) r.writeUInt32LE(n, 12); r.write(code, 24, 'latin1'); this.send(withBody(r.toString('hex'), body)); }
  on(h: Buffer, body: Buffer) {
    if (h[1] !== 0x27) return; const op = h[16], user = h.readUInt32LE(8);
    if (op === 3) return this.reply(h, undefined, this.users.size);
    if (op === 4) return this.reply(h, Buffer.concat([...this.users.values()].map(r => { const x = Buffer.from(r.subarray(0, 72)); x[64] = 2; x[66] = 0; return x; })), this.users.size);
    if (op === 1) { this.log.push(`add ${user} ${body.subarray(20, 36).toString('latin1').replace(/\0+$/, '')} ${body.subarray(75, 99).toString('latin1').replace(/\0+$/, '')}`); if (this.refuse) return this.reply(h, undefined, undefined, '3001'); this.users.set(user, body); return this.reply(h); }
    if (op === 2) { this.log.push(`delete ${user}`); this.users.delete(user); return this.reply(h); }
  }
}

test('card numbers: the same card as a Uni-Ubi terminal writes it (decimal) and as a VIRDI terminal writes it (hex, bytes the other way round)', () => {
  assert.equal(cardAsVirdi('1026300682'), '0A1B2C3D'); assert.equal(cardAsDecimal('0A1B2C3D'), '1026300682'); assert.equal(virdiToDecimal('0A1B2C3D'), '1026300682');
  assert.equal(cardAsVirdi('0a 1b-2c:3d'), '0A1B2C3D'); assert.equal(cardAsDecimal('1026300682'), '1026300682'); assert.equal(cardAsDecimal('0001026300682'.slice(3)), '1026300682');
  assert.equal(cardAsVirdi('7'), '07000000'); assert.equal(cardAsDecimal('07000000'), '07000000', 'eight digits with no letter are read as a decimal number, and kept as typed…'); assert.equal(cardAsDecimal('0x07000000'), '7', '…unless marked as the VIRDI form');
  assert.equal(cardAsVirdi('0x12345678'), '12345678'); assert.equal(virdiToDecimal('12345678'), String(0x78563412), 'what a VIRDI terminal reports is always its own form');
  assert.equal(cardAsVirdi('4294967296'), undefined); assert.equal(cardAsVirdi('ABC'), undefined); assert.equal(cardAsDecimal('not a card'), undefined);
});

test('VIRDI: a user with a card is built exactly as UNIS builds one', () => {
  const b = userRecord(1001, 'TEST ONE', '0A1B2C3D', Date.UTC(2026, 11, 14, 14, 37)); assert.equal(b.length, 99);
  assert.equal(b.subarray(0, 72).toString('hex'), 'e903000048000000ea070c0eea070c0e2a2a2a2a54455354204f4e450000000000000000313030310000000000000000000000000000000000000000000000000600010000000000');
  assert.equal(b.subarray(72).toString('hex'), '021800' + Buffer.from('0A1B2C3D').toString('hex') + '00'.repeat(16));
  assert.equal(userRecord(7, 'Zoë Müller-van der Merwe', 'AB', 0).subarray(20, 36).toString('latin1').replace(/\0+$/, ''), 'Zoe Muller-van', 'a name is cut to what the terminal holds, in plain letters');
});

test('VIRDI: people and their cards go to the terminal by user number; users enrolled at the terminal are never touched', async t => {
  const hub = new VirdiHub(); const saved: Record<string, Record<string, number>> = {}; hub.load = d => saved[d.id] ?? {}; hub.save = (d, m) => { saved[d.id] = m; };
  const registry = new DriverRegistry(); registry.register('virdi', () => new VirdiDriver(hub));
  const store = new Store(), host = new LocalDriverHost(registry), svc = new AccessService(store, host, [1]);
  await hub.start(0); t.after(() => hub.stop());
  svc.addDevice(T, { id: 'gate', name: 'Gate', vendor: 'virdi', host: 'x', options: virdiOptions({ terminalId: 1 }) });
  const term = await new UserTerminal().run(hub.port, '00:02:65:AA:BB:CC');
  term.users.set(500, userRecord(500, 'ENROLLED HERE', 'FFFF', 0));                                                           // someone UNIS or the terminal itself enrolled, with fingerprints we know nothing about
  const sync = async () => { for (let i = 0; i < 4; i++) { await svc.engine.runOnce(); await new Promise(r => setTimeout(r, 15)); } };
  const warned = (id: string) => svc.engine.warnings.filter(w => w.personId === id).map(w => w.message);
  await svc.deviceStatuses(T, { fresh: true });

  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Test', userNo: '1001' }); svc.addCredential(T, ann.id, { type: 'card', value: '0a 1b-2c:3d' });
  const bob = svc.savePerson(T, { firstName: 'Bob', lastName: 'Nocard', userNo: '1002' });
  const cat = svc.savePerson(T, { firstName: 'Cat', lastName: 'Clash', userNo: '500' }); svc.addCredential(T, cat.id, { type: 'card', value: 'C0FFEE01' });
  await sync();
  assert.deepEqual(term.log, ['add 1001 Ann Test 0A1B2C3D'], 'only the person with a card, who is not already there');
  assert.match(warned(bob.id).join(' '), /has no card/); assert.match(warned(cat.id).join(' '), /User 500 was already on this terminal.*left as it is/);
  assert.equal(term.users.get(500)!.subarray(75, 79).toString('latin1'), 'FFFF', 'the user enrolled at the terminal is as they were');
  (await host.driverFor(store.listDevices(T)[0]) as VirdiDriver).flush(); assert.deepEqual(saved.gate, { [ann.id]: 1001 }, 'which people this system put there is written down');

  // who is on the terminal, as the Check users screen sees it: by user number, whoever enrolled them
  const on = await svc.checkDevice(T, 'gate') as any; assert.deepEqual(on.unknown.map((u: any) => u.userId), []); assert.deepEqual(on.missing.map((m: any) => m.id ?? m.personId ?? m.userId), [bob.id]);

  // a new card replaces the old one, here typed as the decimal number a Uni-Ubi terminal shows for it; suspended means off the terminal; active again means back on
  term.log.length = 0; const old = store.credentialsOf(T, ann.id)[0]; svc.addCredential(T, ann.id, { type: 'card', value: String(0x0200EFBE) }); svc.revokeCredential(T, ann.id, old.id); await sync();
  assert.equal(term.log.at(-1), 'add 1001 Ann Test BEEF0002');
  term.log.length = 0; svc.savePerson(T, { ...store.getPerson(T, ann.id)!, status: 'suspended' }); await sync(); assert.deepEqual(term.log, ['delete 1001']); assert.ok(!term.users.has(1001));
  term.log.length = 0; svc.savePerson(T, { ...store.getPerson(T, ann.id)!, status: 'active' }); await sync(); assert.deepEqual(term.log, ['add 1001 Ann Test BEEF0002']);

  // suspending or deleting the person whose number was already on the terminal removes nothing there
  term.log.length = 0; svc.savePerson(T, { ...store.getPerson(T, cat.id)!, status: 'suspended' }); await sync(); svc.deletePerson(T, cat.id); await sync(); assert.deepEqual(term.log, []); assert.ok(term.users.has(500));

  // a changed user number moves the person; a number the terminal cannot hold is said so; a refusal by the terminal is shown
  term.log.length = 0; svc.savePerson(T, { ...store.getPerson(T, ann.id)!, userNo: '2001' }); await sync(); assert.deepEqual(term.log, ['delete 1001', 'add 2001 Ann Test BEEF0002']);
  const big = svc.savePerson(T, { firstName: 'Big', lastName: 'Number', userNo: '123456789' }); svc.addCredential(T, big.id, { type: 'card', value: 'AA' }); await sync();
  assert.match(store.failing(T, 10).find(f => f.personId === big.id)!.lastError, /user number of 1 to 8 digits/);
  term.refuse = true; const dan = svc.savePerson(T, { firstName: 'Dan', lastName: 'Refused', userNo: '3001' }); svc.addCredential(T, dan.id, { type: 'card', value: 'DD' }); await sync();
  assert.match(store.failing(T, 10).find(f => f.personId === dan.id)!.lastError, /refused to take user 3001 \(code 3001\)/); term.refuse = false;

  // after a restart of this server the list of who we put there is read back, so a deleted person is still removed
  host.forget(store.listDevices(T)[0]); const again = await new UserTerminal().run(hub.port, '00:02:65:AA:BB:CC'); again.users = term.users; await new Promise(r => setTimeout(r, 40)); await svc.deviceStatuses(T, { fresh: true });
  svc.deletePerson(T, ann.id); await sync(); assert.deepEqual(again.log.filter(x => x.startsWith('delete')), ['delete 2001']); assert.deepEqual([...again.users.keys()].sort((a, b) => a - b), [500, 3001], 'Ann is gone; the enrolled user and Dan (taken once the terminal stopped refusing) remain');
  again.sock.destroy(); term.sock.destroy();
});
