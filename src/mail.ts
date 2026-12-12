import net from 'node:net';
import tls from 'node:tls';
import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { randomBytes } from 'node:crypto';

export interface MailSettings {
  host: string; port: number;
  /** tls = encrypted from the first byte (usually port 465); starttls = upgraded after connecting (usually 587); none = unencrypted (only for a relay on the same trusted network). */
  security: 'tls' | 'starttls' | 'none';
  username?: string; password?: string;
  fromAddress: string; fromName?: string;
}
export interface MailAttachment { filename: string; contentType: string; base64: string }
export interface MailMessage { to: string[]; subject: string; text: string; attachments?: MailAttachment[] }
export interface MailOptions { timeoutMs?: number; allowLoopback?: boolean; publicOnly?: boolean; allowSelfSigned?: boolean }

export const EMAIL = /^[^\s@<>"',;:\\]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}$/;
const ALLOWED_PORTS = [25, 465, 587, 2525];
/** The only kinds of file this program attaches. */
const ATTACH_TYPES = ['application/pdf', 'text/csv; charset=utf-8'];

/** Check and normalise mail settings. Throws a plain Error with a message fit for the screen. */
export function checkMailSettings(s: any): MailSettings {
  const fail = (m: string) => { throw new Error(m); };
  if (!s || typeof s.host !== 'string' || !/^[A-Za-z0-9.-]{1,253}$/.test(s.host.trim())) fail('the mail server must be a host name or IP address');
  if (!ALLOWED_PORTS.includes(s.port)) fail(`the port must be one of ${ALLOWED_PORTS.join(', ')}`);
  if (!['tls', 'starttls', 'none'].includes(s.security)) fail('security must be tls, starttls or none');
  if (typeof s.fromAddress !== 'string' || !EMAIL.test(s.fromAddress.trim())) fail('the From address must be an email address');
  for (const k of ['username', 'password', 'fromName']) if (s[k] !== undefined && s[k] !== null && (typeof s[k] !== 'string' || s[k].length > 200 || /[\r\n]/.test(s[k]))) fail(`${k} is not valid`);
  if (s.password && !s.username) fail('a password needs a username');
  if (s.username && s.security === 'none') fail('a username and password may only be sent over an encrypted connection (tls or starttls)');
  return { host: s.host.trim(), port: s.port, security: s.security, username: s.username || undefined, password: s.password || undefined, fromAddress: s.fromAddress.trim(), fromName: s.fromName?.trim() || undefined };
}

/** Addresses this server must never be made to connect to on someone's say-so. */
function refused(ip: string, o: MailOptions): string | undefined {
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const loop = v4.startsWith('127.') || ip === '::1' || v4 === '0.0.0.0';
  if (loop) return o.allowLoopback ? undefined : 'this server itself';
  if (v4.startsWith('169.254.') || ip.toLowerCase().startsWith('fe80:')) return 'a link-local address';
  const priv = /^10\./.test(v4) || /^192\.168\./.test(v4) || /^172\.(1[6-9]|2\d|3[01])\./.test(v4) || /^f[cd]/i.test(ip);
  if (priv && o.publicOnly) return 'a private network address';
  return undefined;
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const clean = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();
const encodeHeader = (s: string) => /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`;

/** The message as sent on the wire (exported for tests). Body is base64, so no line of the text can be mistaken for SMTP. */
export function buildMessage(s: MailSettings, m: MailMessage, now = new Date()): string {
  const from = s.fromName ? `${encodeHeader(clean(s.fromName).replace(/["\\]/g, ''))} <${s.fromAddress}>` : s.fromAddress;
  const domain = s.fromAddress.split('@')[1];
  const head = [`From: ${from}`, `To: ${m.to.join(', ')}`, `Subject: ${encodeHeader(clean(m.subject).slice(0, 200))}`, `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomBytes(12).toString('hex')}@${domain}>`, 'MIME-Version: 1.0', 'Auto-Submitted: auto-generated'];
  const lines = (b: string) => b.match(/.{1,76}/g) ?? [''];
  const files = (m.attachments ?? []).filter(f => ATTACH_TYPES.includes(f.contentType) && /^[A-Za-z0-9+/]*={0,2}$/.test(f.base64));
  if (!files.length) return [...head, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', ...lines(b64(m.text))].join('\r\n');
  const bound = 'part-' + randomBytes(12).toString('hex');
  const out = [...head, `Content-Type: multipart/mixed; boundary="${bound}"`, '', `--${bound}`, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', ...lines(b64(m.text))];
  for (const f of files) {
    // Keep the extension when a long name is cut. Plain letters for old mail programs, and the exact name (accents included) for the rest (RFC 2231).
    const full = clean(f.filename).replace(/[\\/:*?"<>|]/g, '_'), dot = full.lastIndexOf('.'), ext = dot > 0 && full.length - dot <= 6 ? full.slice(dot) : '';
    const exact = (full.slice(0, full.length - ext.length).slice(0, 160) + ext) || 'report', name = exact.replace(/[^A-Za-z0-9 ._-]/g, '_');
    const star = name === exact ? '' : `; filename*=UTF-8''${encodeURIComponent(exact).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`;
    out.push(`--${bound}`, `Content-Type: ${f.contentType}; name="${name}"`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename="${name}"${star}`, '', ...lines(f.base64));
  }
  out.push(`--${bound}--`);
  return out.join('\r\n');
}

/** Send one message over SMTP. Resolves when the server has accepted it; rejects with a message fit for the screen. */
export async function sendMail(settings: MailSettings, msg: MailMessage, opts: MailOptions = {}): Promise<void> {
  const s = checkMailSettings(settings), timeout = opts.timeoutMs ?? 15_000;
  const to = msg.to.map(clean); if (!to.length || !to.every(a => EMAIL.test(a))) throw new Error('one of the recipient addresses is not an email address');
  let ip = s.host;
  if (!isIP(s.host)) { try { ip = (await lookup(s.host)).address; } catch { throw new Error(`the mail server name ${s.host} could not be found`); } }
  const why = refused(ip, opts); if (why) throw new Error(`the mail server address is ${why}, which is not allowed`);
  const tlsOpts = { host: ip, port: s.port, servername: isIP(s.host) ? undefined : s.host, rejectUnauthorized: !opts.allowSelfSigned };

  let sock: net.Socket = await new Promise<net.Socket>((res, rej) => {
    const c = s.security === 'tls' ? tls.connect(tlsOpts) : net.connect({ host: ip, port: s.port });
    const t = setTimeout(() => { c.destroy(); rej(new Error('the mail server did not answer in time')); }, timeout);
    c.once(s.security === 'tls' ? 'secureConnect' : 'connect', () => { clearTimeout(t); res(c); });
    c.once('error', e => { clearTimeout(t); rej(new Error(`could not connect to the mail server (${(e as any).code ?? e.message})`)); });
  });

  // one reply at a time: lines "250-..." continue, "250 ..." ends the reply
  let buf = '', waiting: ((r: { code: number; text: string }) => void) | undefined, failed: ((e: Error) => void) | undefined;
  const feed = (d: Buffer) => {
    buf += d.toString('utf8');
    for (;;) {
      const lines = buf.split('\r\n'); let end = -1;
      for (let i = 0; i < lines.length - 1; i++) if (/^\d{3}(?: |$)/.test(lines[i])) { end = i; break; }
      if (end < 0) return;
      const reply = lines.slice(0, end + 1); buf = lines.slice(end + 1).join('\r\n');
      const w = waiting; waiting = undefined; w?.({ code: Number(reply[end].slice(0, 3)), text: reply.map(l => l.slice(4)).join(' ') });
    }
  };
  const wire = (c: net.Socket) => { c.on('data', feed); c.on('error', e => failed?.(new Error(`the connection to the mail server failed (${(e as any).code ?? e.message})`))); c.on('close', () => failed?.(new Error('the mail server closed the connection'))); };
  wire(sock);
  const reply = () => new Promise<{ code: number; text: string }>((res, rej) => {
    const t = setTimeout(() => rej(new Error('the mail server did not answer in time')), timeout);
    waiting = r => { clearTimeout(t); res(r); }; failed = e => { clearTimeout(t); rej(e); };
    feed(Buffer.alloc(0));
  });
  const cmd = async (line: string | null, expect: number[], what: string) => {
    if (line !== null) sock.write(line + '\r\n');
    const r = await reply();
    if (!expect.includes(r.code)) throw new Error(`the mail server refused ${what}: ${r.code} ${r.text}`.slice(0, 300));
    return r;
  };
  try {
    await cmd(null, [220], 'the connection');
    let hello = await cmd('EHLO accessctl', [250], 'the greeting');
    if (s.security === 'starttls') {
      if (!/STARTTLS/i.test(hello.text)) throw new Error('the mail server does not offer encryption (STARTTLS) on this port');
      await cmd('STARTTLS', [220], 'encryption');
      sock.removeAllListeners('data'); sock.removeAllListeners('error'); sock.removeAllListeners('close');
      sock = await new Promise<net.Socket>((res, rej) => { const c = tls.connect({ ...tlsOpts, socket: sock }); c.once('secureConnect', () => res(c)); c.once('error', e => rej(new Error(`the encrypted connection could not be set up (${(e as any).code ?? e.message})`))); });
      buf = ''; wire(sock);
      hello = await cmd('EHLO accessctl', [250], 'the greeting');
    }
    if (s.username) await cmd('AUTH PLAIN ' + b64(`\0${s.username}\0${s.password ?? ''}`), [235], 'the username or password');
    await cmd(`MAIL FROM:<${s.fromAddress}>`, [250], 'the From address');
    for (const a of to) await cmd(`RCPT TO:<${a}>`, [250, 251], `the recipient ${a}`);
    await cmd('DATA', [354], 'the message');
    await cmd(buildMessage(s, { ...msg, to }) + '\r\n.', [250], 'the message');
    sock.write('QUIT\r\n');
  } finally { failed = undefined; waiting = undefined; sock.destroy(); }
}
