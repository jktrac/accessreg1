import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService, virdiOptions } from '../src/service.ts';
import { DriverRegistry } from '../src/drivers/driver.ts';
import { LocalDriverHost } from '../src/drivers/host.ts';
import { VirdiDriver, VirdiHub, frame, tidyMac } from '../src/drivers/virdi.ts';
import type { AccessEvent } from '../src/types.ts';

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
  assert.deepEqual(st.issues, []); assert.match(st.notes[0], /People are not sent to VIRDI terminals yet/);
  assert.deepEqual(learnt, ['gate 00:02:65:AA:BB:CC']); assert.equal((store.listDevices(T)[0].options as any).mac, '00:02:65:AA:BB:CC');

  // events: a known person by card, an unknown card, a fingerprint and a face
  term.send(EVENT(923, 1001, [14, 24, 8], 3, 0, '0A1B2C3D')); assert.equal(await term.take(32), '2113000001000000000000009b03000000000001000000003030303000009400', 'acknowledged as UNIS does');
  term.send(EVENT(924, -1, [14, 24, 10], 3, 1, 'FFEE0011')); await term.take(32); term.send(EVENT(925, 1002, [14, 25, 8], 0, 0)); await term.take(32); term.send(EVENT(926, 1002, [14, 25, 12], 5, 0)); await term.take(32);
  term.send(EVENT(923, 1001, [14, 24, 8], 3, 0, '0A1B2C3D')); await term.take(32);                                           // sent twice by the terminal: kept once
  await until(() => events.length >= 4); await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(events.map(e => [e.time, e.type, e.userId, e.credentialType, e.reason, e.cardNumber]), [
    ['2026-12-14T12:24:08.000Z', 'access_granted', ann.id, 'card', undefined, undefined],                                     // user number 1001 is Ann
    ['2026-12-14T12:24:10.000Z', 'access_denied', undefined, 'card', 'unknown card', 'FFEE0011'],
    ['2026-12-14T12:25:08.000Z', 'access_granted', '1002', 'fingerprint', undefined, undefined],                             // nobody here has user number 1002
    ['2026-12-14T12:25:12.000Z', 'access_granted', '1002', 'face', undefined, undefined]]);
  assert.ok(events.every(e => e.deviceId === 'gate' && e.areaId === undefined && !JSON.stringify(e).includes('ffd8')), 'the snapshot is not kept');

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
