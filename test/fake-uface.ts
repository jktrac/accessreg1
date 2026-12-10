import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in uFace terminal for tests. It speaks the LAN HTTP interface as the driver expects it:
 * form-encoded requests with `pass`, replies of { result, success, data, msg }. It is NOT a substitute for a real terminal.
 */
export class FakeUface {
  password: string;
  people = new Map<string, any>();
  faces = new Map<string, { faceId: string; personId: string; imgBase64: string }>();
  records: any[] = [];
  calls: string[] = [];
  doorOpened = 0;
  server: Server;
  constructor(password = 'pw12345678') {
    this.password = password;
    this.server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://x'), path = url.pathname.slice(1);
      let raw = ''; for await (const c of req) raw += c;
      const q = req.method === 'GET' ? url.searchParams : new URLSearchParams(raw);
      const reply = (ok: boolean, data?: unknown, msg = '') => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ result: 1, success: ok, data, msg })); };
      this.calls.push(path);
      if (path === 'getDeviceKey' && req.method === 'POST') { res.writeHead(405); return res.end(); } // this firmware wants GET: exercises the driver's verb fallback
      if (q.get('pass') !== this.password) return reply(false, undefined, 'password error');
      const p = (k: string) => q.get(k) ?? '';
      // seen on a real terminal: face/find refuses GET with a JSON error and HTTP 200
      if (path === 'face/find' && req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: 'LAN_EXP-1006', msg: 'The GET method is not supported.', result: 0, success: false })); }
      switch (path) {
        case 'getDeviceKey': return reply(true, '84E0F423703E503A');
        case 'person/create': case 'person/update': {
          const person = JSON.parse(p('person'));
          if (!/^[A-Za-z0-9]{1,255}$/.test(person.id)) return reply(false, undefined, 'id format error');
          // seen on a real terminal: "face" and "face plus card" permissions together are refused
          if (person.faceAndCardPermission === 2 && (person.facePermission === 2 || person.idCardPermission === 2)) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: 'LAN_EXP-8022', msg: 'identify mode conflicts', result: 1, success: false })); }
          Object.assign(person, { facePermission: 2, idCardPermission: 2, faceAndCardPermission: 1, ...person });
          if (path === 'person/create' && this.people.has(person.id)) return reply(false, undefined, 'person already exists');
          if (path === 'person/update' && !this.people.has(person.id)) return reply(false, undefined, 'person not exist');
          this.people.set(person.id, person); return reply(true, person);
        }
        case 'person/find': { const l = p('id') === '-1' ? [...this.people.values()] : this.people.has(p('id')) ? [this.people.get(p('id'))] : []; if (l.length) return reply(true, l); return p('id') === '-1' ? reply(true, undefined, 'The number of database personnel is 0') : reply(false, undefined, 'Staff ID does not exist, please call staff registration interface first'); } // both seen on a real terminal
        case 'person/delete': {
          if (!this.people.delete(p('id'))) return reply(false, undefined, 'person not exist');
          for (const [k, f] of this.faces) if (f.personId === p('id')) this.faces.delete(k);
          return reply(true);
        }
        case 'face/find': { const l = [...this.faces.values()].filter(f => f.personId === p('personId')).map(f => ({ faceId: f.faceId, personId: f.personId })); return l.length ? reply(true, l) : reply(false, undefined, 'no photo'); } // assumed, not yet seen
        case 'face/create':
          if (!this.people.has(p('personId'))) return reply(false, undefined, 'person not exist');
          this.faces.set(p('faceId'), { faceId: p('faceId'), personId: p('personId'), imgBase64: p('imgBase64') }); return reply(true);
        case 'face/delete': return reply(this.faces.delete(p('faceId')));
        case 'device/openDoorControl': this.doorOpened++; return reply(true);
        case 'findRecords': {
          const local = (ms: number) => new Date(ms + 120 * 60_000).toISOString().slice(0, 19).replace('T', ' ');
          const all = this.records.filter(r => local(r.time) >= p('startTime') && local(r.time) <= p('endTime'));
          const len = Number(p('length')), i = Number(p('index'));
          return reply(true, { pageInfo: { index: i, length: len, total: all.length }, records: all.slice(i * len, (i + 1) * len) });
        }
        default: res.writeHead(404); return res.end();
      }
    });
  }
  async start() { await new Promise<void>(r => this.server.listen(0, '127.0.0.1', r)); return (this.server.address() as AddressInfo).port; }
  stop() { this.server.close(); }
}
