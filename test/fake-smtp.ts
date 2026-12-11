import net from 'node:net';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A stand-in mail server for tests: records what it was sent. Not a real MTA. */
export class FakeSmtp {
  received: { from: string; to: string[]; data: string; auth?: string; secure: boolean }[] = [];
  rejectRcpt = ''; requireAuth: { user: string; pass: string } | undefined; down = false;
  private server: net.Server; private cert?: { key: Buffer; cert: Buffer };
  constructor(mode: 'none' | 'tls' | 'starttls' = 'none') {
    if (mode !== 'none') {
      const dir = mkdtempSync(join(tmpdir(), 'smtp-'));
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
      this.cert = { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) };
    }
    const handler = (sock: net.Socket, secure: boolean) => this.session(sock, secure, mode);
    this.server = mode === 'tls' ? tls.createServer(this.cert!, s => handler(s, true)) : net.createServer(s => handler(s, false));
  }
  private session(sock: net.Socket, secure: boolean, mode: string) {
    if (this.down) return sock.destroy();
    let buf = '', inData = false, cur = { from: '', to: [] as string[], data: '', auth: undefined as string | undefined, secure };
    const say = (l: string) => sock.write(l + '\r\n');
    const onData = (d: Buffer) => {
      buf += d.toString('utf8');
      for (;;) {
        if (inData) { const i = buf.indexOf('\r\n.\r\n'); if (i < 0) return; cur.data = buf.slice(0, i); buf = buf.slice(i + 5); inData = false; this.received.push(cur); cur = { from: '', to: [], data: '', auth: cur.auth, secure: cur.secure }; say('250 queued'); continue; }
        const i = buf.indexOf('\r\n'); if (i < 0) return; const line = buf.slice(0, i); buf = buf.slice(i + 2);
        const up = line.toUpperCase();
        if (up.startsWith('EHLO')) { say('250-fake'); if (mode === 'starttls' && !cur.secure) say('250-STARTTLS'); say('250 AUTH PLAIN'); }
        else if (up === 'STARTTLS') { say('220 go ahead'); sock.removeListener('data', onData); const t = new tls.TLSSocket(sock, { isServer: true, ...this.cert! }); cur.secure = true; sock = t; t.on('data', onData); t.on('error', () => {}); }
        else if (up.startsWith('AUTH PLAIN')) { const [, u, p] = Buffer.from(line.slice(11), 'base64').toString().split('\0'); if (this.requireAuth && (u !== this.requireAuth.user || p !== this.requireAuth.pass)) say('535 authentication failed'); else { cur.auth = u; say('235 ok'); } }
        else if (up.startsWith('MAIL FROM')) { if (this.requireAuth && !cur.auth) say('530 authentication required'); else { cur.from = line.slice(11, -1); say('250 ok'); } }
        else if (up.startsWith('RCPT TO')) { const a = line.slice(9, -1); if (a === this.rejectRcpt) say('550 no such user here'); else { cur.to.push(a); say('250 ok'); } }
        else if (up === 'DATA') { inData = true; say('354 send it'); }
        else if (up === 'QUIT') { say('221 bye'); sock.end(); }
        else say('500 what?');
      }
    };
    sock.on('data', onData); sock.on('error', () => {});
    say('220 fake smtp');
  }
  async start() { await new Promise<void>(r => this.server.listen(0, '127.0.0.1', r)); return (this.server.address() as net.AddressInfo).port; }
  stop() { this.server.close(); }
  /** The decoded text body of a received message. */
  static body(data: string) { const [, ...rest] = data.split('\r\n\r\n'); return Buffer.from(rest.join('').replace(/\r\n/g, ''), 'base64').toString('utf8'); }
  static header(data: string, name: string) { return (data.split('\r\n\r\n')[0].split('\r\n').find(l => l.toLowerCase().startsWith(name.toLowerCase() + ':')) ?? '').slice(name.length + 1).trim(); }
}
