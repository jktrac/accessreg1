import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import { personFields } from './validate.ts';
import { MESSAGING_COLUMNS, MESSAGING_APPS } from './messaging.ts';
import { getPeopleSettings, missingRequired } from './people-settings.ts';

/** Parse CSV text: quoted fields, doubled quotes, commas or semicolons (Excel in South Africa writes semicolons), any line ending, optional BOM. */
export function parseCsv(text: string): string[][] {
  text = text.replace(/^﻿/, '');
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const delim = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : (firstLine.match(/\t/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? '\t' : ',';
  const rows: string[][] = []; let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = ''; rows.push(row); row = [];
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.map(r => r.map(c => c.trim())).filter(r => r.some(c => c !== ''));
}

const COLUMNS: Record<string, string[]> = {
  employeeNo: ['employeeno', 'employeenumber', 'empno', 'empnumber', 'staffno', 'staffnumber', 'clockno', 'clocknumber', 'payrollno', 'payrollnumber'],
  firstName: ['firstname', 'firstnames', 'first', 'givenname', 'name'],
  lastName: ['lastname', 'surname', 'last', 'familyname'],
  fullName: ['fullname', 'employeename', 'nameandsurname'],
  email: ['email', 'emailaddress', 'mail'], phone: ['phone', 'cell', 'cellphone', 'mobile', 'tel', 'telephone', 'contactnumber'],
  company: ['company', 'employer', 'contractor'], card: ['card', 'cardno', 'cardnumber', 'tag', 'tagnumber', 'accesscard'],
  title: ['title'], knownAs: ['knownas', 'nickname', 'preferredname'], idNumber: ['idnumber', 'idno', 'identitynumber', 'said'], passportNumber: ['passport', 'passportnumber', 'passportno'],
  nationality: ['nationality'], gender: ['gender', 'sex'], dateOfBirth: ['dateofbirth', 'dob', 'birthdate'], address: ['address'], branch: ['branch'], department: ['department', 'dept'],
  costCentre: ['costcentre', 'costcenter'], region: ['region'], division: ['division', 'businessunit'], workGroup: ['workgroup', 'team', 'crew', 'section'], supervisor: ['supervisor', 'supervisorname', 'teamleader'], extension: ['extension', 'ext', 'extensionnumber', 'extno'], position: ['position', 'jobtitle'], occupation: ['occupation'], skills: ['skills'], empCategory: ['category', 'employmentcategory', 'empcategory', 'employmenttype'],
  groups: ['groups', 'group', 'accessgroup', 'accessgroups'], status: ['status'], expiresAt: ['expires', 'expiresat', 'expiry', 'expirydate', 'enddate', 'accessends'], kind: ['kind', 'type', 'persontype'],
};
export const IMPORT_TEMPLATE = 'Employee no,First name,Last name,Email,Phone,Company,Card,Groups,Status,Expires\nE1001,Thandi,Nkosi,thandi@example.co.za,082 000 0000,,0004521,Office staff,active,\nE1002,Pieter,Botha,,,,,Office staff;Warehouse,active,2027-06-30\n';
const MAX_ROWS = 5000;

/** DD/MM/YYYY (the South African habit) or YYYY-MM-DD, to an ISO date at the end of that day. */
function toDate(v: string): string {
  let m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/), y = 0, mo = 0, d = 0;
  if (m) [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  else if ((m = v.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/))) [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  else throw new Error(`"${v}" is not a date; use YYYY-MM-DD or DD/MM/YYYY`);
  const t = new Date(Date.UTC(y, mo - 1, d, 23, 59, 59));
  if (t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) throw new Error(`"${v}" is not a real date`);
  return t.toISOString();
}

export interface ImportResult {
  dryRun: boolean; total: number; created: number; updated: number; unchanged: number;
  errors: { line: number; message: string }[]; columns: string[]; ignoredColumns: string[];
}

/**
 * Create or update people from a CSV. Existing people are matched by employee number.
 * A dry run reports exactly what would happen and writes nothing. Rows with a problem are skipped and reported; the rest go in.
 */
export function importPeople(svc: AccessService, tenant: string, csv: string, opts: { dryRun: boolean; updateExisting: boolean; /** Leave the messaging columns out (the licence does not include them). */ noMessaging?: boolean }, actor = 'system'): ImportResult {
  const rows = parseCsv(csv);
  if (rows.length < 2) throw new HttpError(400, 'the file needs a header row and at least one person');
  if (rows.length - 1 > MAX_ROWS) throw new HttpError(413, `at most ${MAX_ROWS} people per file; split the file`);
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const header = rows[0], col: Record<string, number> = {}, ignored: string[] = [];
  header.forEach((hd, i) => {
    const key = Object.keys(COLUMNS).find(k => COLUMNS[k].includes(norm(hd))), app = Object.keys(MESSAGING_COLUMNS).find(k => MESSAGING_COLUMNS[k].includes(norm(hd)));
    if (key && col[key] === undefined) col[key] = i; else if (!key && app && col['msg:' + app] === undefined) col['msg:' + app] = i; else if (hd) ignored.push(hd);
  });
  if (col.firstName === undefined && col.fullName === undefined) throw new HttpError(400, 'no name column found. The header row needs "First name" and "Last name" (or "Full name")');
  const settings = getPeopleSettings(svc.store, tenant);
  const groups = new Map(svc.store.listGroups(tenant).map(g => [g.name.trim().toLowerCase(), g.id]));
  const people = svc.store.listPeople(tenant);
  const byEmpNo = new Map(people.filter(p => p.employeeNo).map(p => [p.employeeNo!.trim().toLowerCase(), p]));
  const byName = new Map(people.filter(p => !p.employeeNo).map(p => [`${p.firstName} ${p.lastName}`.trim().toLowerCase(), p]));
  const res: ImportResult = { dryRun: opts.dryRun, total: rows.length - 1, created: 0, updated: 0, unchanged: 0, errors: [], columns: Object.keys(col).map(k => k.startsWith('msg:') ? MESSAGING_APPS[k.slice(4)] : k), ignoredColumns: ignored };
  const seenEmp = new Map<string, number>(), seenCard = new Map<string, number>();
  const plan: { line: number; id?: string; fields: Record<string, unknown>; card?: string }[] = [];

  rows.slice(1).forEach((r, idx) => {
    const line = idx + 2, get = (k: string) => (col[k] === undefined ? '' : r[col[k]] ?? '').trim();
    try {
      let first = get('firstName'), last = get('lastName');
      if (col.fullName !== undefined && !first) { const w = get('fullName').split(/\s+/).filter(Boolean); first = w.slice(0, -1).join(' ') || w[0] || ''; last = w.length > 1 ? w[w.length - 1] : ''; }
      else if (col.lastName === undefined && first.includes(' ')) { const w = first.split(/\s+/); first = w.slice(0, -1).join(' '); last = w[w.length - 1]; } // a single "Name" column
      if (!first) throw new Error('the name is empty');
      const emp = get('employeeNo'), card = get('card').replace(/\s+/g, '');
      if (emp) { const dup = seenEmp.get(emp.toLowerCase()); if (dup) throw new Error(`employee number ${emp} is also on line ${dup}`); seenEmp.set(emp.toLowerCase(), line); }
      if (card) { const dup = seenCard.get(card); if (dup) throw new Error(`the same card is also on line ${dup}`); seenCard.set(card, line); }
      const groupIds = get('groups').split(/[;|]/).map(g => g.trim()).filter(Boolean).map(g => { const id = groups.get(g.toLowerCase()); if (!id) throw new Error(`there is no access group called "${g}". Create it first, or correct the name`); return id; });
      const body: Record<string, unknown> = { firstName: first, lastName: last };
      if (emp) body.employeeNo = emp;
      for (const k of ['email', 'phone', 'company', 'title', 'knownAs', 'idNumber', 'passportNumber', 'nationality', 'address', 'branch', 'department', 'costCentre', 'region', 'division', 'workGroup', 'supervisor', 'extension', 'position', 'occupation'] as const) if (get(k)) body[k] = get(k);
      if (get('gender')) body.gender = ({ m: 'M', male: 'M', f: 'F', female: 'F', other: 'Other' } as Record<string, string>)[get('gender').toLowerCase()] ?? get('gender');
      if (get('empCategory')) body.empCategory = ({ permanent: 'permanent', permanentparttime: 'permanent_pt', parttime: 'part_time', casual: 'casual', seasonal: 'seasonal' } as Record<string, string>)[get('empCategory').toLowerCase().replace(/[^a-z]/g, '')] ?? get('empCategory');
      if (get('dateOfBirth')) body.dateOfBirth = toDate(get('dateOfBirth')).slice(0, 10);
      const msgs = opts.noMessaging ? [] : Object.keys(MESSAGING_COLUMNS).filter(a => get('msg:' + a)).map(a => ({ app: a, handle: get('msg:' + a) })); if (msgs.length) body.messaging = msgs;
      if (get('skills')) body.skills = get('skills').split(/[;|]/).map(x => x.trim()).filter(Boolean);
      if (groupIds.length) body.accessGroupIds = groupIds; // an empty cell leaves an existing person's groups (and every other field) as they are
      if (get('status')) body.status = get('status').toLowerCase();
      if (get('kind')) body.kind = get('kind').toLowerCase();
      if (get('expiresAt')) body.expiresAt = toDate(get('expiresAt'));
      const fields = personFields(body);
      const existing = emp ? byEmpNo.get(emp.toLowerCase()) : undefined;
      // a filled messaging column replaces that app on someone already on file; their other apps stay
      if (fields.messaging && existing?.messaging) fields.messaging = [...existing.messaging.filter(m => !msgs.some(x => x.app === m.app)), ...(fields.messaging as any[])];
      if (!emp && byName.has(`${first} ${last}`.trim().toLowerCase())) throw new Error(`${first} ${last} already exists and the row has no employee number, so it is not clear whether this is the same person`);
      if (existing && !opts.updateExisting) { res.unchanged++; return; }
      const merged: any = { ...(existing ?? { ...settings.defaults, employeeNo: settings.employeeNo.auto ? 'auto' : undefined }), ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) };
      const missing = missingRequired(svc.store, tenant, merged);
      if (missing.length) throw new Error(`required and empty: ${missing.join(', ')}`);
      if (card) { const holder = svc.cardHolder(tenant, card); if (holder && holder.id !== existing?.id) throw new Error(`the card (ending ${card.slice(-4)}) already belongs to ${holder.firstName} ${holder.lastName}`); }
      if (existing) {
        const same = Object.entries(fields).every(([k, v]) => JSON.stringify((existing as any)[k]) === JSON.stringify(v));
        const hasCard = !card || svc.cardHolder(tenant, card)?.id === existing.id;
        if (same && hasCard) { res.unchanged++; return; }
        res.updated++; plan.push({ line, id: existing.id, fields, card: hasCard ? undefined : card });
      } else { res.created++; plan.push({ line, fields, card: card || undefined }); }
    } catch (e: any) { res.errors.push({ line, message: String(e?.message ?? e) }); }
  });

  if (!opts.dryRun && plan.length) {
    svc.store.tx(() => {
      for (const step of plan) {
        const cur = step.id ? svc.store.getPerson(tenant, step.id) : undefined;
        const p = svc.savePerson(tenant, { ...(cur ?? {}), ...step.fields } as any, actor, { enforceRequired: true });
        if (step.card) {
          const old = svc.store.credentialsOf(tenant, p.id).filter(c => c.type === 'card' && !c.revokedAt);
          svc.addCredential(tenant, p.id, { type: 'card', value: step.card }, actor);
          for (const c of old) svc.revokeCredential(tenant, p.id, c.id, actor);
        }
      }
    });
    svc.store.audit(tenant, actor, 'people.import', { created: res.created, updated: res.updated, unchanged: res.unchanged, errors: res.errors.length });
  }
  res.errors = res.errors.slice(0, 200);
  return res;
}
