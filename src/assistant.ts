import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import { hostProblem } from './sso.ts';
import type { PayScriptService } from './payscript.ts';

/**
 * The assistant: a helper inside the application that a user asks "how do I…?" and that answers with the steps and a button
 * to the right screen. It can also draft a pay rate rule from a description in plain words.
 *
 * It works in two ways:
 *  - Built in. The question is matched against the help topics below, which are part of the application. Nothing leaves the
 *    server and no outside service is needed.
 *  - With an AI service, where the supplier has allowed AI for the account and the client's administrator has switched it on
 *    and entered the client's own key (the double knock). The AI then words the answer and can turn a description into a rule.
 *
 * What goes to the AI service: the user's question and the last few turns of the conversation, the help topics, the list of
 * what a pay rate formula may use, and the codes and names of the hour categories and note types. No person, clocking, visit
 * or timesheet is ever sent.
 *
 * The assistant changes nothing. A rule it drafts is checked by the same parser as a rule typed by hand, shown to the user,
 * and saved only when an administrator saves it on the settings screen.
 */

export interface Topic {
  id: string; title: string;
  /** The screen it is done on, and for Settings the section. */ tab: string; cat?: string;
  /** Only an administrator can do it. */ admin?: boolean;
  /** A guided tour of that screen, by key, where there is one. */ tour?: string;
  /** Words people use when they ask for this, beyond those in the title. */ words: string;
  steps: string[]; note?: string;
}

export const TOPICS: Topic[] = [
  { id: 'find-person', title: 'Find a person', tab: 'people', tour: 'people', words: 'search look up employee staff contractor who record open', steps: ['Open People.', 'Type part of the name or number in the search box. The list narrows as you type.', 'Filter by department, branch or status if you need to.', 'Double-click the row, or press Edit, to open the record.'] },
  { id: 'add-person', title: 'Add a person', tab: 'people', tour: 'people', words: 'new employee staff contractor create enrol register hire', steps: ['Open People and press Add person.', 'Fill in first name and surname, and any fields your administrator has made required.', 'Under Access, choose an access profile or access groups, and add a card, PIN or face.', 'Press Add person. The change is sent to the terminals by itself.'] },
  { id: 'import-people', title: 'Import many people from a file', tab: 'people', words: 'csv spreadsheet bulk upload excel load many employees', steps: ['Open People and find "Import people from a CSV file".', 'Download the template and fill it in, one person a line.', 'Upload the file.', 'Read the result: it lists every line that was not accepted and why.'] },
  { id: 'card-face', title: 'Give a person a card, PIN or face', tab: 'people', words: 'enrol enroll tag fob credential photo biometric fingerprint scan', steps: ['Open the person under People and go to Access.', 'Card: type the number, or press "Scan card at terminal" and present the card.', 'PIN: 4 to 8 digits. Two people cannot have the same PIN.', 'Face: upload a photo, press "Use camera", or press "Enrol face at terminal".', 'Press Save changes.'] },
  { id: 'suspend', title: 'Suspend, block or delete a person', tab: 'people', words: 'stop access disable block list blacklist remove leaver left resign terminate', steps: ['Open the person under People.', 'Change the status: Suspended keeps the record but refuses every door; Block list refuses everywhere and raises an alarm.', 'For a planned absence, add the dates under Suspension instead.', 'To remove the person, press Delete. They are taken off every terminal.'] },
  { id: 'certificates', title: 'Record a certificate, medical, induction or permit', tab: 'people', words: 'expiry expire training licence renew compliance', steps: ['Open the person under People.', 'Under "Certificates, medicals, inductions and permits", add the item with its expiry date.', 'Press Save changes.', 'To renew, change the expiry date. Access comes back by itself.'], note: 'The kinds of item, their notice period and whether an expired one refuses access are set under Settings, Privacy and compliance.' },
  { id: 'id-card', title: 'Print an ID card', tab: 'idcards', tour: 'idcards', words: 'badge print zebra design photo', steps: ['Open People, then ID cards.', 'Choose the people.', 'Check the preview.', 'Press Print.'], note: 'The card design is set under Settings, ID Cards.' },
  { id: 'why-refused', title: 'Find out why a person was refused at a door', tab: 'events', tour: 'events', words: 'denied cannot get in access not working rejected door wont open', steps: ['Open Events.', 'Filter on the person, or on Result: refused.', 'Read the reason on the refusal.', 'Then check the person\'s record: status, start and end dates, access groups, the schedule for that time of day, and any expired certificate.'], note: 'A new person may still be waiting for a terminal that is offline: see Sync in the menu under your name.' },
  { id: 'alarm', title: 'Deal with an alarm', tab: 'alarms', tour: 'alarms', words: 'acknowledge close door forced held open tamper offline', steps: ['Open Events, then Alarms.', 'Press Acknowledge to show you are dealing with it.', 'When it is dealt with, press Close alarm, choose the issue and add notes.', 'Press Record and close.'] },
  { id: 'audit', title: 'See who changed something', tab: 'audit', words: 'audit trail history log who did changed record change', steps: ['Open Events, then Audit.', 'Filter by date, user, action or any text.', 'Download the result if you need to keep it.'] },
  { id: 'access-group', title: 'Set up who may go where, and when', tab: 'access', tour: 'access', admin: true, words: 'access group profile schedule area time zone door permission rights', steps: ['Open Access Register, then Access rules.', 'Add the areas (and campuses, buildings and floors if you use them).', 'Add a schedule: the times of day access is allowed, per day of the week.', 'Add an access group: a set of areas with one schedule.', 'Combine groups into an access profile if people need several.', 'Give the profile or groups to people on their record under People.'] },
  { id: 'give-access', title: 'Give a person access to an area', tab: 'people', words: 'grant allow add door area group profile', steps: ['Open the person under People and go to Access.', 'Choose an access profile, access groups of their own, or both.', 'Press Save changes. The terminals are updated by themselves.'], note: 'To see what a group or profile opens, press Chart on its row under Access Register, Access rules.' },
  { id: 'holidays', title: 'Load the public holidays', tab: 'access', admin: true, words: 'public holiday bank calendar', steps: ['Open Access Register, then Access rules, and find Public holidays.', 'Press "Load public holidays" and choose the year.', 'Add a day of your own with "Add holiday" if you need one.', 'For each schedule, choose what a holiday means: normal times, closed or special times.'], note: 'Time Register uses the same holidays.' },
  { id: 'terminal', title: 'Add or check a terminal', tab: 'devices', admin: true, words: 'device reader clock uface virdi offline connect time sync users', steps: ['Open Devices in the menu under your name.', 'Press Add and enter the name, address, area and direction. A terminal with no direction is a time clock.', 'On a terminal\'s row: "Check users" compares the people on it with the system; "Set terminal clock" corrects its time.', 'Open Sync to see changes still waiting for a terminal.'] },
  { id: 'visitor-book', title: 'Book a visitor', tab: 'visitors', tour: 'visitors', words: 'invite guest contractor visit pre-register appointment', steps: ['Open Visitors, then the Visitors screen.', 'Under "Invite a visitor or contractor", enter the name, company and email.', 'Choose the host. Every visit needs a host.', 'Enter the purpose and the times expected.', 'Press Invite.'] },
  { id: 'visitor-checkin', title: 'Check a visitor in or out', tab: 'visitors', tour: 'visitors', words: 'arrive reception sign in leave check-in check-out', steps: ['Open Visitors, then the Visitors screen.', 'Find the visit in the list.', 'Press Check in. The visitor now has visitor access.', 'Press Check out when they leave.'], note: 'If check-in is refused, the message says why: pre-registration not done, a permit that has run out, or an ID number on the blacklist.' },
  { id: 'meetings', title: 'See the meeting rooms and their bookings', tab: 'meetingreg', words: 'teams outlook room booking calendar meeting', steps: ['Open Visitors, then Meetings.', 'Each room shows whether it is free now, and its bookings for today and tomorrow.'], note: 'Rooms are booked in Teams or Outlook. The connection is set under Settings, Meetings.' },
  { id: 'report', title: 'Run a report', tab: 'reports', tour: 'reports', words: 'export download pdf excel csv list print who is on site', steps: ['Open Reports.', 'Choose the report.', 'Set the filters shown for it.', 'Press Run.', 'Download the result as PDF, Excel or CSV.'] },
  { id: 'report-writer', title: 'Make a report of your own', tab: 'repwriter', tour: 'repwriter', words: 'report writer custom report own report build create new report design share report standard report my reports describe', steps: ['Open Reports, then Report writer.', 'Describe the report in your own words and press "Draft the report". Answer any question it asks.', 'Check the report below the conversation: what it is built on, the period, the rows to keep, the grouping and the columns.', 'Choose who can see it: only you, everyone, or chosen user types and users.', 'Press Preview, then "Save the report". Run it from "Your reports" or from the Reports screen.'], note: 'An administrator can make a report a standard report. A report never shows a user more than the standard report it is built on.' },
  { id: 'report-structure', title: 'Print a report by company, region, branch, department or supervisor', tab: 'reports', tour: 'reports', words: 'hierarchy structure print by region branch division department workgroup work group supervisor levels group headings organisation', steps: ['Open Reports and choose a report about people.', 'Under "Print by", choose a view.', 'Press Run: the rows come under a heading for each part of the business.', 'Download PDF for paper; CSV and Excel carry the levels as the first columns.'], note: 'An administrator sets up the levels and the views under Settings, General, Reporting structure. Region, division, work group and supervisor are filled in on each person\'s record.' },
  { id: 'report-schedule', title: 'Have a report emailed on a schedule', tab: 'reports', admin: true, words: 'automatic email weekly daily monthly send recurring', steps: ['Open Reports and set the report and its filters.', 'Under "Email this report on a schedule", choose the period covered, how often, the time of day, the file type and who receives it.', 'Save the schedule.'], note: 'This needs the email server under Settings, Communication.' },
  { id: 'rollcall', title: 'Run an emergency roll call', tab: 'rollcall', tour: 'rollcall', words: 'evacuation fire drill muster assembly headcount emergency', steps: ['Open Roll call, enter the reason and press "Start a roll call".', 'Each marshal opens Roll call on their phone.', 'Press Safe for each person found, or Not on site for someone confirmed to have left.', 'Press "Close the roll call" when it is over.'] },
  { id: 'inout', title: 'See who is in and who is out', tab: 'board', words: 'in out board presence who is here at work available extension', steps: ['Open In/Out.', 'Search by name, extension or phone number.', 'Make a view of your own under My views: all staff, some departments, or people by name.', 'To be told when someone arrives, select their name and choose "Notify me when".'] },
  { id: 'hotlist', title: 'Work through the timesheet hotlist', tab: 'tna', tour: 'tna', words: 'exception missing clocking absent late early overtime timesheet problems daily check', steps: ['Open WFM, then Time Register.', 'The hotlist lists only the days that need a look. Use the buttons above it to show one kind at a time.', 'Start with Missing clocking: payroll is refused while one is missing.', 'Press Correct on a row to open that person and day.'] },
  { id: 'correct-day', title: 'Correct a clocking or a day', tab: 'tna', tour: 'tna', words: 'fix forgot clock in out missing punch edit time change clocking wrong', steps: ['Open WFM, then Time Register.', 'Under "Correct a day", choose the person and the day (or press Correct on the hotlist).', 'Enter the missing In or Out time and a reason.', 'Press Save correction.'], note: 'To add or leave out a single clocking, or change its direction, use "Clockings of a day". A day that is approved must have its approval taken off first.' },
  { id: 'approve', title: 'Approve the timesheets of a period', tab: 'tna', words: 'authorise authorize sign off seal period end week month certify', steps: ['Open WFM, then Time Register.', 'Clear every missing clocking in the period first.', 'Set the dates at the top to the period.', 'Press "Approve the period". Where authorisation is in levels, press "Authorise the days waiting for me" instead.'] },
  { id: 'payroll', title: 'Make the payroll file', tab: 'tna', words: 'export pay period file vip paywell sage format download wages salary', steps: ['Open WFM, then Time Register.', 'On the Pay period card, choose the pay group and period and press Show.', 'Check the summary.', 'Choose the format and press "Download in this format".'], note: 'A file is refused, naming people, while a clocking is missing or days are not yet approved.' },
  { id: 'overtime', title: 'Authorise overtime', tab: 'tna', words: 'approve overtime extra hours pre-authorise limit', steps: ['Open WFM, then Time Register.', 'On the Overtime card, choose the people, the day or run of days, and the hours a day.', 'Enter a reason and save.', 'Enter 0 hours to take an authorisation off.'] },
  { id: 'leave-hours', title: 'Add leave or other hours by hand', tab: 'tna', words: 'leave sick annual allowance hours category add manual', steps: ['Open WFM, then Time Register.', 'Under "Hours by category", choose the people and the category.', 'Choose the days and the hours a day.', 'Press Add.'] },
  { id: 'note', title: 'Write a note about an employee', tab: 'tna', words: 'sick note warning awol commendation rating discipline permission', steps: ['Open WFM, then Time Register.', 'Under "Employee notes and rating", choose the people, the type and the day.', 'Type the note and save.'], note: 'A note type can count as permission to be away. That is set under Settings, Time Register, Note types.' },
  { id: 'shifts', title: 'Set up a shift', tab: 'settings', cat: 'tna', admin: true, words: 'shift times start end break grace working hours night', steps: ['Open Settings, then Time Register.', 'On the Shifts card, add the shift with its start and end, its breaks and its working days.', 'Choose what happens to overtime on the shift.', 'Give the shift to people on their record, or in bulk on the Time Register screen.'] },
  { id: 'hour-categories', title: 'Set up hour categories', tab: 'settings', cat: 'tna', admin: true, words: 'category rate code payroll code overtime 1.5 double time types of hours', steps: ['Open Settings, then Time Register.', 'On the Hour categories card, add each category with its code, name, rate and payroll code.', 'Choose which kind of time goes to which category.', 'Save.'] },
  { id: 'pay-rules', title: 'Write a pay rate rule', tab: 'settings', cat: 'tna', admin: true, words: 'rate rule formula script calculate condition scripting pay rule hours in excess standard', steps: ['Open Settings, then Time Register, and find "Pay rate rules".', 'Press Add a rule and give it a name and the hour category the hours go to.', 'Write the quantity as a formula, for example max(0, worked - standard).', 'Write the condition, if there is one, for example not prev.absentNoPermission.', 'Press Check, then try it on a person and a day to see the working.', 'Save, and switch the rules on.'], note: 'Describe the rule to me in your own words and, where AI answers are switched on, I will draft the formula for you to check.' },
  { id: 'roster-week', title: 'Plan a week on the roster', tab: 'shiftreg', tour: 'shiftreg', words: 'roster schedule shift plan rota copy week publish assign', steps: ['Open WFM, then Shift Register, and go to the week.', 'Press "Copy the week before", or roll out a rotating pattern.', 'Click a day to give a person a shift.', 'Press "Fill open shifts by category" to share out the open shifts.', 'Read "To check", then press Publish.'] },
  { id: 'roster-leave', title: 'Record leave or availability on the roster', tab: 'shiftreg', words: 'leave holiday time off available unavailable days off', steps: ['Open WFM, then Shift Register.', 'Click the person\'s name on the roster.', 'Under "Leave and other time off", enter the dates and the kind of leave.', 'Under "A normal week", set the days and times they can work.'] },
  { id: 'user', title: 'Add a user who signs in to the system', tab: 'admins', admin: true, words: 'user account login operator receptionist password role type', steps: ['Open Users in the menu under your name.', 'Add a user with a username, a password and an email address.', 'Choose the user type, and a region if they should see only some people.', 'Save. Give each person their own account.'] },
  { id: 'password', title: 'Change your password or switch on two-factor sign-in', tab: 'account', words: 'password 2fa two factor authenticator security my account', steps: ['Open Account in the menu under your name.', 'To change your password, enter the old and the new one.', 'To switch on two-factor sign-in, scan the code with an authenticator app and enter a code from it.'] },
  { id: 'email-server', title: 'Set up email', tab: 'settings', cat: 'comms', admin: true, words: 'smtp mail server email not arriving notification', steps: ['Open Settings, then Communication.', 'Enter the mail server, port, username and password.', 'Press "Save and send test".', 'If an email does not arrive, the Email log shows the mail server\'s answer.'] },
  { id: 'logo', title: 'Put your company logo on the system', tab: 'settings', cat: 'general', admin: true, words: 'brand branding company name logo reports', steps: ['Open Settings, then General.', 'On "Company name and logo", enter the name and upload the logo.', 'Save. It appears on the screens, the reports and the ID cards.'] },
  { id: 'backup', title: 'Check the backups', tab: 'settings', cat: 'general', admin: true, words: 'backup restore database copy safe', steps: ['Open Settings, then General.', 'The Database backup card shows the last backup and lists the ones kept.', 'Copy the backups to another place regularly.'] },
  { id: 'privacy', title: 'Answer a privacy request', tab: 'settings', cat: 'privacy', admin: true, words: 'popia gdpr erase delete data copy subject access request', steps: ['Open Settings, then Privacy and compliance, and record the request.', 'To give the person a copy, open their record, open Privacy at the bottom and press "Download everything held about this person".', 'To delete them, press "Erase this person" and confirm.', 'Mark the request Completed or Refused.'] },
  { id: 'message-users', title: 'Send a message to users', tab: 'messages', admin: true, words: 'banner notice announce broadcast tell inform users notification change rule maintenance', steps: ['Open Messages in the menu under your name.', 'Choose the kind, and type a heading and the message.', 'Choose who it is for: all users, chosen user types, or chosen users.', 'Set from and until if it should show for a set time, and tick "I have read this" if users must confirm.', 'Press Send. It shows as a banner at the top of every screen.'], note: 'After you save a setting you are offered "Tell users", which opens this form with the setting filled in.' },
  { id: 'my-messages', title: 'See your messages', tab: 'messages', words: 'banner notices inbox dismissed read earlier message', steps: ['Open Messages in the menu under your name.', 'New messages also show as a banner at the top of every screen.', 'Press Dismiss, or "I have read this" where the sender asks for it.'] },
  { id: 'dashboard', title: 'Read and arrange the dashboard', tab: 'dashboard', tour: 'dashboard', words: 'home overview panels arrange hide detail', steps: ['Open Dashboard.', 'Double-click a panel, or press Detail, to see the list behind the number.', 'Press Arrange to move panels or hide those you do not need.', 'Press Done. The arrangement is your own.'] },
];

const STOP = new Set('a an the to of in on for and or is are do does how can i my me we you it this that with at by from be what where when which who whom there their them if so as into up out about want need would like please show tell get make'.split(' '));
const SAME: Record<string, string> = { employee: 'person', employees: 'person', staff: 'person', worker: 'person', workers: 'person', people: 'person', persons: 'person', guest: 'visitor', guests: 'visitor', device: 'terminal', devices: 'terminal', reader: 'terminal', readers: 'terminal', punch: 'clocking', clock: 'clocking', clocked: 'clocking', rota: 'roster', authorize: 'authorise', authorise: 'authorise', approve: 'authorise', approval: 'authorise', denied: 'refused', rejected: 'refused', salary: 'payroll', wages: 'payroll', badge: 'card', tag: 'card', delete: 'remove', create: 'add', new: 'add', fix: 'correct', edit: 'correct', guests_: 'visitor' };
const stem = (w: string) => { const s = SAME[w] ?? w; return s.length > 4 ? s.replace(/(ing|ed|es|s)$/, '') : s; };
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9.\s-]/g, ' ').split(/\s+/).filter(w => w && !STOP.has(w)).map(stem);

/** The topics that fit a question best, best first, with how well they fit. */
export function match(question: string, topics: Topic[] = TOPICS): { topic: Topic; score: number }[] {
  const q = new Set(words(question)); if (!q.size) return [];
  return topics.map(topic => { const title = new Set(words(topic.title)), kw = new Set(words(topic.words)), body = new Set(words(topic.steps.join(' '))); let score = 0; for (const w of q) score += title.has(w) ? 3 : kw.has(w) ? 2 : body.has(w) ? 0.5 : 0; return { topic, score: score / Math.sqrt(q.size) }; })
    .filter(x => x.score >= 1.4).sort((a, b) => b.score - a.score).slice(0, 4);
}
const RULE_ASK = /\b(rate|rule|formula|script|scripting|calculat\w*)\b/i, RULE_ABOUT = /\b(hours?|overtime|standard|absent|worked|allowance|pay|shift|late)\b/i;
export const looksLikeRule = (q: string) => RULE_ASK.test(q) && RULE_ABOUT.test(q) && q.trim().split(/\s+/).length >= 7;

export interface AssistantSettings { enabled: boolean; ai: { enabled: boolean; format: 'anthropic' | 'openai'; url: string; model: string; hasKey: boolean } }
export interface Draft { name: string; category: string; categoryId?: string; quantity: string; when: string; mode: 'move' | 'add'; from: string; explanation: string; problems: string[] }
export interface Reply { text: string; topics: { id: string; title: string; tab: string; cat?: string; admin: boolean; tour?: string; steps: string[]; note?: string }[]; draft?: Draft; by: 'built-in' | 'ai'; notice?: string }

const FORMATS = { anthropic: { url: 'https://api.anthropic.com/v1/messages', model: 'claude-sonnet-5-5' }, openai: { url: 'https://api.openai.com/v1/chat/completions', model: '' } };
const show = (t: Topic) => ({ id: t.id, title: t.title, tab: t.tab, ...(t.cat ? { cat: t.cat } : {}), admin: !!t.admin, ...(t.tour ? { tour: t.tour } : {}), steps: t.steps, ...(t.note ? { note: t.note } : {}) });

export class AssistantService {
  private svc: AccessService; private scripts?: PayScriptService;
  /** The supplier's half of the double knock. */ allowedBySupplier: (tenant: string) => boolean = () => true;
  /** How the AI service is reached. Tests replace it. */ fetch: typeof fetch = (...a) => fetch(...a);
  /** Whether an address is one this server may call. Tests replace it. */ allowed: (url: string) => Promise<string | undefined> = async url => { try { return await hostProblem(new URL(url), false); } catch { return 'it is not a web address'; } };
  constructor(svc: AccessService, scripts?: PayScriptService) { this.svc = svc; this.scripts = scripts; }
  private get store() { return this.svc.store; }

  settings(tenant: string): AssistantSettings {
    let v: any = {}; try { v = JSON.parse(this.store.getSetting(tenant, 'assistant.settings') ?? '{}'); } catch { v = {}; }
    const format = v.ai?.format === 'openai' ? 'openai' : 'anthropic';
    return { enabled: v.enabled !== false, ai: { enabled: v.ai?.enabled === true, format, url: v.ai?.url || FORMATS[format].url, model: v.ai?.model ?? FORMATS[format].model, hasKey: !!this.store.getSecretSetting(tenant, 'assistant.key') } };
  }
  /** Whether AI answers are really in use: allowed by the supplier, switched on by the client, and with a key. */
  aiLive(tenant: string) { const s = this.settings(tenant); return s.enabled && s.ai.enabled && s.ai.hasKey && this.allowedBySupplier(tenant); }

  /** `ai.key`: a new key; an empty string keeps the one on file; null removes it. */
  async set(tenant: string, input: any, actor: string): Promise<AssistantSettings> {
    const cur = this.settings(tenant), a = input?.ai ?? {}, format = a.format === undefined ? cur.ai.format : a.format === 'openai' ? 'openai' : 'anthropic';
    const url = String(a.url ?? (format === cur.ai.format ? cur.ai.url : FORMATS[format].url)).trim() || FORMATS[format].url, model = String(a.model ?? (format === cur.ai.format ? cur.ai.model : FORMATS[format].model)).trim().slice(0, 80);
    const aiOn = a.enabled === undefined ? cur.ai.enabled : a.enabled === true, enabled = input?.enabled === undefined ? cur.enabled : input.enabled === true;
    if (!/^https:\/\//i.test(url)) throw new HttpError(400, 'the address of the AI service must start with https://');
    if (aiOn && !cur.ai.enabled && !this.allowedBySupplier(tenant)) throw new HttpError(403, 'Your supplier has not enabled AI for this account. Ask them to switch it on first.');
    if (aiOn) { const bad = await this.allowed(url); if (bad) throw new HttpError(400, `the address of the AI service cannot be used: ${bad}`); if (!model) throw new HttpError(400, 'enter the model of the AI service'); }
    if (a.key === null) this.store.setSecretSetting(tenant, 'assistant.key', ''); else if (typeof a.key === 'string' && a.key.trim()) this.store.setSecretSetting(tenant, 'assistant.key', a.key.trim());
    if (aiOn && !this.store.getSecretSetting(tenant, 'assistant.key')) throw new HttpError(400, 'AI answers need the key of your AI service');
    this.store.setSetting(tenant, 'assistant.settings', JSON.stringify({ enabled, ai: { enabled: aiOn, format, url, model } }));
    this.store.audit(tenant, actor, 'assistant.settings', { enabled, ai: aiOn, format, url, model, keyChanged: a.key === null || (typeof a.key === 'string' && !!a.key.trim()) });
    return this.settings(tenant);
  }

  /** What the assistant can be asked, for the first screen of the panel: the topics for the screen the user is on first. */
  topics(tab?: string) { const here = TOPICS.filter(t => t.tab === tab), rest = TOPICS.filter(t => t.tab !== tab); return [...here, ...rest].map(t => ({ id: t.id, title: t.title, tab: t.tab, admin: !!t.admin })); }

  /** Checks a drafted rule with the same parser as a rule typed by hand, and finds its category. */
  private vet(tenant: string, d: any): Draft | undefined {
    if (!d || typeof d !== 'object' || !this.scripts) return undefined;
    const ref = this.scripts.reference(tenant), want = String(d.category ?? '').trim(), cat = ref.categories.find(c => c.code.toLowerCase() === want.toLowerCase()) ?? ref.categories.find(c => c.name.toLowerCase() === want.toLowerCase());
    const quantity = String(d.quantity ?? '').trim().slice(0, 400), when = String(d.when ?? '').trim().slice(0, 400), c = this.scripts.check({ quantity, when }), problems = c.errors.map(e => `The ${e.field === 'when' ? 'condition' : 'quantity'}: ${e.message}`);
    if (!cat) problems.push(want ? `There is no hour category "${want}" yet. Add it under Hour categories, or choose another.` : 'Choose the hour category the hours go to.');
    return { name: String(d.name ?? '').trim().slice(0, 80) || 'New rule', category: cat?.code ?? want, ...(cat ? { categoryId: cat.id } : {}), quantity, when, mode: d.mode === 'add' ? 'add' : 'move', from: ['overtime', 'normal', 'sunday', 'holiday'].includes(d.from) ? d.from : 'any', explanation: String(d.explanation ?? '').trim().slice(0, 600), problems };
  }

  private builtIn(question: string, isAdmin: boolean): Reply {
    const found = match(question), rule = looksLikeRule(question), topics = (rule ? [TOPICS.find(t => t.id === 'pay-rules')!, ...found.map(f => f.topic).filter(t => t.id !== 'pay-rules').slice(0, 1)] : found.slice(0, found[1] && found[1].score > found[0].score * 0.75 ? 3 : 1).map(f => f.topic));
    if (!topics.length) return { by: 'built-in', topics: [], text: 'I could not match that to anything I can show. Try a few words about what you want to do, such as "add a person", "correct a clocking" or "make the payroll file".' };
    const first = topics[0];
    const text = rule ? 'That is a pay rate rule. It is written as a formula under Settings, Time Register, Pay rate rules. Here is how, and what a formula can use is listed on that card.' : topics.length > 1 ? 'Here is what fits best. The others may be what you meant.' : `Here is how to ${first.title.charAt(0).toLowerCase()}${first.title.slice(1)}.`;
    return { by: 'built-in', text: text + (first.admin && !isAdmin ? ' An administrator does this.' : ''), topics: topics.map(show) };
  }

  /** The instructions the AI service is given. Everything it may say about the application is in here. */
  prompt(tenant: string, tab?: string): string {
    const ref = this.scripts?.reference(tenant);
    return [
      'You are the help assistant inside TracRegisterOne, a system for access control (Access Register), visitors and time and attendance (Time Register and Shift Register).',
      'Answer only from the help topics below. If the question is not covered, say so in one sentence and suggest the nearest topic. Never invent a screen, button or setting. Be brief and plain. You cannot change anything or see any data: you explain, and the user does it.',
      'Reply with one JSON object and nothing else: {"text": string, "topics": [topic ids, best first, at most 3], "rule": null or {"name": string, "category": hour category code, "quantity": formula, "when": formula or "", "mode": "move" or "add", "from": "any"|"overtime"|"normal"|"sunday"|"holiday", "explanation": string}}.',
      '"text" is one to three sentences. The steps of the topics you name are shown to the user beneath it, so do not repeat them.',
      tab ? `The user is on the screen "${tab}".` : '',
      'HELP TOPICS', ...TOPICS.map(t => `- ${t.id}: ${t.title}${t.admin ? ' (administrators)' : ''}. ${t.steps.join(' ')}${t.note ? ' ' + t.note : ''}`),
      ...(ref ? [
        'PAY RATE RULES', 'When the user describes how hours should be paid or categorised, fill in "rule" and name the topic pay-rules. A rule sends minutes of one day to an hour category. "quantity" is a formula giving minutes; "when" is a formula giving true or false ("" for always). mode "move" reclassifies hours the day already has (the total stays the same), taken from "from"; mode "add" adds minutes on top, as an allowance. All times are minutes; write hours as 8h, minutes as 30m.',
        'A formula may use ONLY these names, the operators + - * / < <= > >= == != and or not, brackets, numbers, and these functions. Anything else is refused.',
        'Names: ' + ref.variables.map(v => `${v.name} (${v.type}: ${v.text})`).join('; '),
        'Prefixes on any name: ' + ref.prefixes.map(p => `${p.name}. (${p.text})`).join('; '),
        'Functions: ' + ref.functions.map(f => f.text).join('; '),
        'Hour categories (use the code): ' + (ref.categories.map(c => `${c.code} = ${c.name}`).join('; ') || 'none yet'),
        'Note types (codes for note("CODE")): ' + (ref.noteTypes.map(t => `${t.code} = ${t.name}${t.permission ? ' (counts as permission)' : ''}`).join('; ') || 'none yet'),
        'Examples: ' + ref.examples.map(e => `"${e.name}" → quantity: ${e.quantity}${e.when ? `, when: ${e.when}` : ''}`).join(' | '),
        'In "explanation", say in plain words what the rule does and name anything you had to assume. If the description cannot be written with the names above, set "rule" to null and say what is missing.',
      ] : []),
    ].filter(Boolean).join('\n');
  }

  /** For another part of the system that drafts with the same AI service (the report writer). The same key, address and checks. */
  callText(tenant: string, system: string, turns: { role: 'user' | 'assistant'; content: string }[]) { return this.callAi(tenant, system, turns); }
  private async callAi(tenant: string, system: string, turns: { role: 'user' | 'assistant'; content: string }[]): Promise<string> {
    const s = this.settings(tenant), key = this.store.getSecretSetting(tenant, 'assistant.key'); if (!key) throw new HttpError(409, 'the key of the AI service is missing');
    const bad = await this.allowed(s.ai.url); if (bad) throw new HttpError(409, `the address of the AI service cannot be used: ${bad}`);
    const anth = s.ai.format === 'anthropic';
    const body = anth ? { model: s.ai.model, max_tokens: 900, system, messages: turns } : { model: s.ai.model, max_tokens: 900, messages: [{ role: 'system', content: system }, ...turns] };
    const headers: Record<string, string> = anth ? { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { 'content-type': 'application/json', authorization: `Bearer ${key}` };
    let res: Response; try { res = await this.fetch(s.ai.url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(45_000) }); } catch (e) { throw new HttpError(502, `The AI service could not be reached: ${e instanceof Error ? e.message : e}`); }
    const text = await res.text(); let j: any; try { j = JSON.parse(text); } catch { j = undefined; }
    if (!res.ok) throw new HttpError(502, `The AI service refused the question (${res.status}): ${String(j?.error?.message ?? text).slice(0, 200)}`);
    const out = anth ? (Array.isArray(j?.content) ? j.content.filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('') : '') : j?.choices?.[0]?.message?.content;
    if (typeof out !== 'string' || !out.trim()) throw new HttpError(502, 'The AI service sent back nothing that could be read.');
    return out;
  }

  /**
   * Answers a question. `history` is the earlier turns of this conversation, oldest first; only the last few are used.
   * With AI answers off, or when the AI service fails, the built-in answer is given, and `notice` says why.
   */
  async ask(tenant: string, input: any, who: { actor: string; isAdmin: boolean }): Promise<Reply> {
    const s = this.settings(tenant); if (!s.enabled) throw new HttpError(404, 'the assistant is switched off');
    const question = String(input?.question ?? '').trim().slice(0, 1000); if (!question) throw new HttpError(400, 'type a question');
    const tab = typeof input?.tab === 'string' ? input.tab.slice(0, 30) : undefined, local = this.builtIn(question, who.isAdmin);
    if (!this.aiLive(tenant)) return looksLikeRule(question) && this.scripts ? { ...local, notice: s.ai.enabled ? undefined : 'With AI answers switched on (Settings, AI), I can draft the formula from your description.' } : local;
    const history = (Array.isArray(input?.history) ? input.history : []).filter((t: any) => (t?.role === 'user' || t?.role === 'assistant') && typeof t.content === 'string').slice(-6).map((t: any) => ({ role: t.role, content: t.content.slice(0, 1000) }));
    while (history.length && history[0].role !== 'user') history.shift();
    try {
      const raw = await this.callAi(tenant, this.prompt(tenant, tab), [...history, { role: 'user', content: question }]), m = /\{[\s\S]*\}/.exec(raw); let j: any; try { j = m ? JSON.parse(m[0]) : undefined; } catch { j = undefined; }
      if (!j || typeof j.text !== 'string') throw new HttpError(502, 'The AI service did not answer in the form asked for.');
      const ids: string[] = Array.isArray(j.topics) ? j.topics.map(String) : [], topics = ids.map(id => TOPICS.find(t => t.id === id)).filter((t): t is Topic => !!t).slice(0, 3), draft = who.isAdmin ? this.vet(tenant, j.rule) : undefined;
      if (draft && !topics.some(t => t.id === 'pay-rules')) topics.unshift(TOPICS.find(t => t.id === 'pay-rules')!);
      this.store.audit(tenant, who.actor, 'assistant.ai', { chars: question.length, drafted: !!draft });      // that the AI service was used, never what was asked
      return { by: 'ai', text: j.text.trim().slice(0, 1200) + (j.rule && !who.isAdmin ? ' An administrator writes pay rate rules.' : ''), topics: topics.map(show), ...(draft ? { draft } : {}) };
    } catch (e) { if (!(e instanceof HttpError)) throw e; return { ...local, notice: `${e.message.replace(/[.\s]*$/, '')}. This is the built-in answer.` }; }
  }
}
