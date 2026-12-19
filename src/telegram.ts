// Telegram notices to hosts about their visitors.
//
// A Telegram bot cannot write to someone first: the person has to open a chat with the bot. So each person gets a personal link
// (https://t.me/<bot>?start=<code>); when they open it and press Start, the bot receives "/start <code>" and we know which chat is theirs.
// Messages are read by asking Telegram for updates (getUpdates), which needs only an outbound connection: no public address or webhook.
//
// The supplier's bot serves every client unless a client sets up a bot of their own.
import { randomBytes } from 'node:crypto';
import type { Person } from './types.ts';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';
import { WA_TEMPLATES, type WaKind } from './whatsapp.ts';

export type TgCall = (token: string, method: string, body: unknown) => Promise<{ ok: boolean; result?: any; description?: string; error_code?: number }>;
export interface TgSettings { enabled: boolean; /** Also a message at every door the visitor uses. */ doors: boolean }
interface Code { tenant: string; personId: string; at: number }
interface Out { tenant: string; chatId: string; text: string; tries: number; at: number; to: string }
const CODE_DAYS = 14, TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/;
const realCall: TgCall = async (token, method, body) => {
  let res: Response;
  try { res = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) }); }
  catch (e: any) { throw new Error('Telegram could not be reached from this server: ' + (e?.cause?.code ?? e?.message ?? 'no connection')); }
  return await res.json().catch(() => ({ ok: false, description: 'Telegram answered with something unreadable (HTTP ' + res.status + ')' })) as any;
};

export class TelegramService {
  private store: Store; private platformTenant?: string; private call: TgCall; private queue: Out[] = []; private logs = new Map<string, { at: string; to: string; text: string; result: string }[]>(); private busy = false;
  /** Set when licensing is on. */ licensed?: (tenant: string) => boolean;
  constructor(store: Store, opts: { platformTenant?: string; call?: TgCall } = {}) { this.store = store; this.platformTenant = opts.platformTenant?.trim() || undefined; this.call = opts.call ?? realCall; }

  // ---- the bot
  private bot(owner: string): { token: string; username: string } | undefined { const token = this.store.getSecretSetting(owner, 'telegram.token'), username = this.store.getSetting(owner, 'telegram.bot'); return token && username ? { token, username } : undefined; }
  /** What may be shown of a bot: its name, never its token. */
  shown(owner: string) { const b = this.bot(owner); return b ? { configured: true, username: b.username } : { configured: false }; }
  /** Check a bot token with Telegram and keep it. */
  async setBot(owner: string, token: unknown, actor = 'system') {
    const t = typeof token === 'string' ? token.trim() : ''; if (!TOKEN.test(t)) throw new HttpError(400, 'That does not look like a bot token. BotFather gives it as numbers, a colon, then letters: 123456789:AA...');
    let me; try { me = await this.call(t, 'getMe', {}); } catch (e: any) { throw new HttpError(502, e.message); }
    if (!me.ok || !me.result?.username) throw new HttpError(400, 'Telegram did not accept that token' + (me.description ? `: ${me.description}` : '') + '. Copy it again from BotFather.');
    this.store.setSecretSetting(owner, 'telegram.token', t); this.store.setSetting(owner, 'telegram.bot', String(me.result.username)); this.store.setSetting(owner, 'telegram.offset', '0');
    this.store.audit(owner, actor, 'telegram.bot', { username: me.result.username });
    return this.shown(owner);
  }
  removeBot(owner: string, actor = 'system') { this.store.setSecretSetting(owner, 'telegram.token', ''); this.store.setSetting(owner, 'telegram.bot', ''); this.store.audit(owner, actor, 'telegram.bot_removed', {}); }
  /** The bot a client's messages go through: their own, or the supplier's. */
  botFor(tenant: string): { owner: string; token: string; username: string; via: 'own' | 'supplier' } | undefined {
    const own = this.bot(tenant); if (own) return { owner: tenant, ...own, via: 'own' };
    const sup = this.platformTenant && this.platformTenant !== tenant ? this.bot(this.platformTenant) : undefined; return sup ? { owner: this.platformTenant!, ...sup, via: 'supplier' } : undefined;
  }
  settings(tenant: string): TgSettings { try { const v = JSON.parse(this.store.getSetting(tenant, 'telegram.settings') ?? '{}'); return { enabled: v.enabled === true, doors: v.doors === true }; } catch { return { enabled: false, doors: false }; } }
  setSettings(tenant: string, input: any, actor = 'system'): TgSettings {
    const v = { enabled: input?.enabled === true, doors: input?.doors === true }; if (v.enabled && !this.botFor(tenant)) throw new HttpError(409, 'set up a bot first');
    this.store.setSetting(tenant, 'telegram.settings', JSON.stringify(v)); this.store.audit(tenant, actor, 'telegram.settings', v); return v;
  }
  notReady(tenant: string): string | undefined {
    if (this.licensed && !this.licensed(tenant)) return 'Telegram notices are not part of the licence'; if (!this.botFor(tenant)) return 'no bot is set up'; if (!this.settings(tenant).enabled) return 'Telegram notices are switched off';
    return undefined;
  }

  // ---- linking a person to their chat
  private codes(owner: string): Record<string, Code> { try { return JSON.parse(this.store.getSetting(owner, 'telegram.codes') ?? '{}'); } catch { return {}; } }
  private saveCodes(owner: string, c: Record<string, Code>) { this.store.setSetting(owner, 'telegram.codes', JSON.stringify(c)); }
  /** A personal link for one person. Opening it and pressing Start joins their Telegram to their record. Valid for 14 days; a new link replaces the old one. */
  linkFor(tenant: string, personId: string, actor = 'system', now = Date.now()): { url: string; validDays: number } {
    const p = this.store.getPerson(tenant, personId); if (!p) throw new HttpError(404, 'person not found');
    const bot = this.botFor(tenant); if (!bot) throw new HttpError(409, 'No Telegram bot is set up yet (Settings > Telegram notices).');
    const all = Object.fromEntries(Object.entries(this.codes(bot.owner)).filter(([, c]) => now - c.at < CODE_DAYS * 86_400_000 && !(c.tenant === tenant && c.personId === personId)));
    const code = randomBytes(18).toString('base64url'); all[code] = { tenant, personId, at: now }; this.saveCodes(bot.owner, all);
    this.store.audit(tenant, actor, 'telegram.link_made', { personId });
    return { url: `https://t.me/${bot.username}?start=${code}`, validDays: CODE_DAYS };
  }
  unlink(tenant: string, personId: string, actor = 'system') {
    const p = this.store.getPerson(tenant, personId); if (!p) throw new HttpError(404, 'person not found');
    this.store.savePerson({ ...p, telegramChatId: undefined, telegramName: undefined, telegramLinkedAt: undefined }); this.store.audit(tenant, actor, 'telegram.unlinked', { personId });
  }

  // ---- reading what people send the bot, and sending what is waiting
  /** Ask each bot for new messages and send what is queued. Run every few seconds. */
  async poll(now = Date.now()): Promise<{ linked: number; sent: number; failed: number }> {
    const out = { linked: 0, sent: 0, failed: 0 }; if (this.busy) return out; this.busy = true;
    try {
      const owners = [...new Set([...(this.platformTenant ? [this.platformTenant] : []), ...this.store.allTenants()])].filter(o => this.bot(o));
      for (const owner of owners) {
        const bot = this.bot(owner)!; let res;
        try { res = await this.call(bot.token, 'getUpdates', { offset: Number(this.store.getSetting(owner, 'telegram.offset') ?? 0), timeout: 0, allowed_updates: ['message'] }); } catch { continue; }
        if (!res.ok || !Array.isArray(res.result)) continue;
        for (const u of res.result) {
          this.store.setSetting(owner, 'telegram.offset', String(Number(u.update_id) + 1));
          const msg = u.message, text = typeof msg?.text === 'string' ? msg.text.trim() : '', chatId = msg?.chat?.id; if (chatId === undefined || msg?.chat?.type !== 'private') continue;
          const say = (t: string) => this.call(bot.token, 'sendMessage', { chat_id: chatId, text: t }).catch(() => undefined);
          const start = /^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{10,64})$/.exec(text);
          if (start) {
            const codes = this.codes(owner), c = codes[start[1]], p = c && now - c.at < CODE_DAYS * 86_400_000 ? this.store.getPerson(c.tenant, c.personId) : undefined;
            if (!c || !p) { await say('This link is no longer valid. Please ask for a new one.'); continue; }
            delete codes[start[1]]; this.saveCodes(owner, codes);
            this.store.savePerson({ ...p, telegramChatId: String(chatId), telegramName: [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ').slice(0, 80) || msg.from?.username || undefined, telegramLinkedAt: new Date(now).toISOString() });
            this.store.audit(c.tenant, 'telegram', 'telegram.linked', { personId: p.id }); out.linked++;
            await say(`Thank you, ${p.firstName}. You will now get TracRegisterOne notices about your visitors here. Send /stop to end them.`);
          } else if (/^\/stop\b/.test(text)) {
            let n = 0; for (const t of this.store.allTenants()) { if (this.botFor(t)?.owner !== owner) continue; for (const p of this.store.listPeople(t)) if (p.telegramChatId === String(chatId)) { this.store.savePerson({ ...p, telegramChatId: undefined, telegramName: undefined, telegramLinkedAt: undefined }); this.store.audit(t, 'telegram', 'telegram.unlinked', { personId: p.id, by: 'the person, with /stop' }); n++; } }
            await say(n ? 'You will get no more notices here.' : 'This chat was not receiving notices.');
          } else await say('This bot only sends notices from TracRegisterOne. To receive them, open the personal link you were given. Send /stop to end them.');
        }
      }
      // what is waiting to go out: three tries each, a few seconds apart
      for (const m of this.queue.splice(0)) {
        const bot = this.botFor(m.tenant); let result = 'not sent: no bot is set up';
        if (bot) { try { const r = await this.call(bot.token, 'sendMessage', { chat_id: m.chatId, text: m.text }); result = r.ok ? 'sent' : `not sent: ${r.error_code === 403 ? 'the person has blocked the bot or ended the chat' : r.description ?? 'Telegram refused it'}`; if (!r.ok && r.error_code !== 403 && r.error_code !== 400 && ++m.tries < 3) { this.queue.push(m); continue; } }
          catch (e: any) { if (++m.tries < 3) { this.queue.push(m); continue; } result = 'not sent: ' + e.message; } }
        result === 'sent' ? out.sent++ : out.failed++;
        const log = this.logs.get(m.tenant) ?? []; log.unshift({ at: new Date(m.at).toISOString(), to: m.to, text: m.text, result }); this.logs.set(m.tenant, log.slice(0, 50));
      }
    } finally { this.busy = false; }
    return out;
  }
  /** The last 50 messages since the server started. */
  log(tenant: string) { return this.logs.get(tenant) ?? []; }

  /** A plain message to a person who has linked Telegram. False when Telegram is not in use here or they have not linked it. */
  sendText(tenant: string, person: Person, text: string, now = Date.now()): boolean { if (this.notReady(tenant) || !person.telegramChatId) return false; this.queue.push({ tenant, chatId: person.telegramChatId, text, tries: 0, at: now, to: `${person.firstName} ${person.lastName}`.trim() }); return true; }
  /** Called by the visitor module. Returns what happened, for the notice log, or undefined when Telegram is not in use. */
  hostNotice(tenant: string, host: Person, kind: Exclude<WaKind, 'test'>, params: string[], now = Date.now()): string | undefined {
    if (this.notReady(tenant)) return undefined;
    if (kind === 'door' && !this.settings(tenant).doors) return undefined;
    if (!host.telegramChatId) return 'not sent: the host has not linked Telegram';
    const text = WA_TEMPLATES[kind].text.replace(/\{\{(\d)\}\}/g, (_, n) => params[Number(n) - 1] ?? '');
    this.queue.push({ tenant, chatId: host.telegramChatId, text, tries: 0, at: now, to: `${host.firstName} ${host.lastName}`.trim() });
    return 'queued';
  }
  /** Send a test message to a linked person. */
  test(tenant: string, personId: string, now = Date.now()) {
    const why = this.notReady(tenant); if (why) throw new HttpError(409, why);
    const p = this.store.getPerson(tenant, personId); if (!p?.telegramChatId) throw new HttpError(409, 'this person has not linked Telegram yet');
    this.queue.push({ tenant, chatId: p.telegramChatId, text: 'TracRegisterOne: this is a test message. Telegram notices are working.', tries: 0, at: now, to: `${p.firstName} ${p.lastName}`.trim() });
  }
}
