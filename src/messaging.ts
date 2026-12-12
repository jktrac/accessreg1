// Messaging and social media contacts on a person's record: WhatsApp, Telegram, KakaoTalk and the like.
// A record holds a short list of { app, handle }. The handle is whatever that app goes by: a number, a username or a profile link.
import { HttpError } from './service.ts';

export const MESSAGING_APPS: Record<string, string> = {
  whatsapp: 'WhatsApp', telegram: 'Telegram', kakao: 'KakaoTalk', messenger: 'Messenger', signal: 'Signal', wechat: 'WeChat', line: 'LINE', viber: 'Viber', teams: 'Microsoft Teams',
  instagram: 'Instagram', facebook: 'Facebook', linkedin: 'LinkedIn', x: 'X (Twitter)', tiktok: 'TikTok', other: 'Other',
};
export interface MessagingContact { app: string; /** For "other": what the app is called. */ name?: string; handle: string }
const MAX = 10;
const tidy = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

/** Check a submitted list. Empty handles are dropped, so a blank row on the form is not an error; the same app and handle twice is kept once. */
export function messagingList(v: unknown): MessagingContact[] | undefined {
  if (v === null || v === '') return undefined;
  if (!Array.isArray(v)) throw new HttpError(400, 'messaging must be a list of { app, handle }');
  const out: MessagingContact[] = [];
  for (const x of v) {
    if (!x || typeof x !== 'object' || typeof x.app !== 'string' || !(x.app in MESSAGING_APPS)) throw new HttpError(400, `messaging: choose the app from the list (${Object.values(MESSAGING_APPS).join(', ')})`);
    if (x.handle !== undefined && x.handle !== null && typeof x.handle !== 'string' && typeof x.handle !== 'number') throw new HttpError(400, 'messaging: the number or username must be text');
    if (String(x.handle ?? '').length > 100) throw new HttpError(400, 'messaging: a number or username can be at most 100 characters');
    const handle = tidy(x.handle, 100), name = x.app === 'other' ? tidy(x.name, 30) || undefined : undefined;
    if (!handle) continue;
    if (!out.some(o => o.app === x.app && o.name === name && o.handle.toLowerCase() === handle.toLowerCase())) out.push(name ? { app: x.app, name, handle } : { app: x.app, handle });
  }
  if (out.length > MAX) throw new HttpError(400, `at most ${MAX} messaging and social media contacts per person`);
  return out.length ? out : undefined;
}
export const appName = (m: MessagingContact) => m.app === 'other' ? m.name || 'Other' : MESSAGING_APPS[m.app] ?? m.app;
/** One line for a report: "WhatsApp: 082 555 0101; Telegram: @ann". */
export const messagingText = (list?: MessagingContact[]) => (list ?? []).map(m => `${appName(m)}: ${m.handle}`).join('; ');
/** Spreadsheet headings recognised on import, by app (already lower-cased, letters and digits only). */
export const MESSAGING_COLUMNS: Record<string, string[]> = {
  whatsapp: ['whatsapp', 'whatsappnumber', 'whatsappno'], telegram: ['telegram'], kakao: ['kakao', 'kakaotalk', 'kakaoid'], messenger: ['messenger', 'facebookmessenger', 'fbmessenger'], signal: ['signal'],
  wechat: ['wechat', 'weixin'], line: ['line', 'lineid'], viber: ['viber'], teams: ['teams', 'microsoftteams', 'msteams'], instagram: ['instagram'], facebook: ['facebook'], linkedin: ['linkedin'], x: ['x', 'twitter'], tiktok: ['tiktok'],
};
