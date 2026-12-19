import { randomUUID } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { TnaService, DayRow } from './tna.ts';
import type { HourCategoryService } from './hourcats.ts';
import type { NoteService } from './notes.ts';

/**
 * Pay rate rules (Time Register): the client's own rules for which hours go to which hour category, written as formulas.
 *
 * A rule says "this many minutes of the day go to this category, when this is true". Both are short formulas over the day as the
 * timesheet worked it out (time worked, standard time, late, the day of the week and so on), the day before, and the previous
 * day the person was due to work. Example, "Rate 5 is everything over the standard hours, unless the person was away without
 * permission on their previous working day":
 *
 *     quantity:  max(0, worked - standard)
 *     when:      not prev.absentNoPermission
 *
 * A formula is a calculation and nothing else: it cannot read or change anything, loop, or call outside the list of functions
 * below. It is parsed here and worked out here; nothing is ever handed to the JavaScript engine to run.
 *
 * A rule either moves hours the day already has (so the day's total never changes) or adds hours on top (an allowance).
 * Rules apply from their own start date, in the order of the list, to each day separately, before any period overtime.
 * With no rules, or with the rules switched off, nothing here changes anything.
 */

// ---- the formula language

type Tok = { t: 'num' | 'str' | 'id' | 'op' | 'end'; v: string; n?: number; at: number };
export type Node =
  | { k: 'num'; v: number } | { k: 'str'; v: string } | { k: 'bool'; v: boolean } | { k: 'var'; name: string; at: number }
  | { k: 'call'; name: string; args: Node[]; at: number } | { k: 'un'; op: string; a: Node; at: number } | { k: 'bin'; op: string; a: Node; b: Node; at: number };
export type Value = number | boolean | string;
export class FormulaError extends Error { at: number; constructor(msg: string, at: number) { super(msg); this.at = at; } }

const MAX_LEN = 400, MAX_DEPTH = 40;

function tokens(src: string): Tok[] {
  if (src.length > MAX_LEN) throw new FormulaError(`a formula is at most ${MAX_LEN} characters`, MAX_LEN);
  const out: Tok[] = []; let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {       // 480, 7.5, 8h, 30m, 8:30 — all minutes
      const m = /^(\d{1,2}):([0-5]\d)(?![\w:.])/.exec(src.slice(i)); if (m) { out.push({ t: 'num', v: m[0], n: Number(m[1]) * 60 + Number(m[2]), at: i }); i += m[0].length; continue; }
      const n = /^(\d+(?:\.\d+)?|\.\d+)(h|m)?(?![\w.])/.exec(src.slice(i)); if (!n) throw new FormulaError('this number is not written correctly. Write minutes (480), hours (8h), or hours and minutes (8:00)', i);
      out.push({ t: 'num', v: n[0], n: Number(n[1]) * (n[2] === 'h' ? 60 : 1), at: i }); i += n[0].length; continue;
    }
    if (c === '"' || c === "'") { const j = src.indexOf(c, i + 1); if (j < 0) throw new FormulaError('this text has no closing quote', i); out.push({ t: 'str', v: src.slice(i + 1, j), at: i }); i = j + 1; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?/.exec(src.slice(i)); if (id) { out.push({ t: 'id', v: id[0], at: i }); i += id[0].length; continue; }
    const op = /^(<=|>=|==|!=|<>|[-+*/(),<>=])/.exec(src.slice(i)); if (op) { out.push({ t: 'op', v: op[0] === '<>' ? '!=' : op[0] === '=' ? '==' : op[0], at: i }); i += op[0].length; continue; }
    throw new FormulaError(`"${c}" cannot be used in a formula`, i);
  }
  out.push({ t: 'end', v: '', at: src.length }); return out;
}

/** Turns a formula into a tree. Throws a FormulaError that says what is wrong and where. */
export function parse(src: string): Node {
  const toks = tokens(String(src ?? '')); let p = 0, depth = 0;
  const peek = () => toks[p], take = () => toks[p++], isOp = (v: string) => peek().t === 'op' && peek().v === v, isWord = (v: string) => peek().t === 'id' && peek().v.toLowerCase() === v;
  const deeper = <T>(f: () => T): T => { if (++depth > MAX_DEPTH) throw new FormulaError('this formula is nested too deeply', peek().at); try { return f(); } finally { depth--; } };
  const or = (): Node => { let a = and(); while (isWord('or')) { const at = take().at; a = { k: 'bin', op: 'or', a, b: and(), at }; } return a; };
  const and = (): Node => { let a = not(); while (isWord('and')) { const at = take().at; a = { k: 'bin', op: 'and', a, b: not(), at }; } return a; };
  const not = (): Node => isWord('not') ? deeper(() => { const at = take().at; return { k: 'un', op: 'not', a: not(), at }; }) : cmp();
  const cmp = (): Node => { const a = add(); if (peek().t === 'op' && ['<', '<=', '>', '>=', '==', '!='].includes(peek().v)) { const o = take(); return { k: 'bin', op: o.v, a, b: add(), at: o.at }; } return a; };
  const add = (): Node => { let a = mul(); while (isOp('+') || isOp('-')) { const o = take(); a = { k: 'bin', op: o.v, a, b: mul(), at: o.at }; } return a; };
  const mul = (): Node => { let a = unary(); while (isOp('*') || isOp('/')) { const o = take(); a = { k: 'bin', op: o.v, a, b: unary(), at: o.at }; } return a; };
  const unary = (): Node => isOp('-') ? deeper(() => { const at = take().at; return { k: 'un', op: '-', a: unary(), at }; }) : primary();
  const primary = (): Node => deeper(() => {
    const t = take();
    if (t.t === 'num') return { k: 'num', v: t.n! };
    if (t.t === 'str') return { k: 'str', v: t.v };
    if (t.t === 'op' && t.v === '(') { const e = or(); if (!isOp(')')) throw new FormulaError('a closing bracket ) is missing', peek().at); take(); return e; }
    if (t.t === 'id') {
      const low = t.v.toLowerCase(); if (low === 'true' || low === 'yes') return { k: 'bool', v: true }; if (low === 'false' || low === 'no') return { k: 'bool', v: false };
      if (['and', 'or', 'not'].includes(low)) throw new FormulaError(`"${t.v}" is in the wrong place`, t.at);
      if (isOp('(')) { take(); const args: Node[] = []; if (!isOp(')')) { do { args.push(or()); } while (isOp(',') && take()); } if (!isOp(')')) throw new FormulaError('a closing bracket ) is missing', peek().at); take(); return { k: 'call', name: t.v, args, at: t.at }; }
      return { k: 'var', name: t.v, at: t.at };
    }
    throw new FormulaError(t.t === 'end' ? 'the formula stops too early' : `"${t.v}" is in the wrong place`, t.at);
  });
  const e = or(); if (peek().t !== 'end') throw new FormulaError(`"${peek().v}" is in the wrong place`, peek().at); return e;
}

/** What a formula can read about a day. Minutes unless it says otherwise. */
export const DAY_VARS: Record<string, { type: 'number' | 'boolean' | 'string'; text: string }> = {
  worked: { type: 'number', text: 'Time worked on the day' },
  standard: { type: 'number', text: 'The standard time of the day: the length of the shift, less its unpaid breaks' },
  normal: { type: 'number', text: 'Normal time, as the timesheet worked it out' },
  overtime: { type: 'number', text: 'Overtime that counts, as the timesheet worked it out' },
  sunday: { type: 'number', text: 'Sunday time' },
  holiday: { type: 'number', text: 'Public holiday time' },
  night: { type: 'number', text: 'Time inside the night allowance window' },
  late: { type: 'number', text: 'Minutes late' },
  early: { type: 'number', text: 'Minutes left early' },
  away: { type: 'number', text: 'Minutes clocked out during the day' },
  breaks: { type: 'number', text: 'How many times the person clocked out and back in (a count, not minutes)' },
  pendingOvertime: { type: 'number', text: 'Worked beyond the shift but not counted: waiting for authorisation' },
  dayOfWeek: { type: 'number', text: 'The day of the week: 0 Sunday, 1 Monday … 6 Saturday' },
  present: { type: 'boolean', text: 'The person worked' },
  absent: { type: 'boolean', text: 'The person was due to work and did not' },
  incomplete: { type: 'boolean', text: 'A clocking is missing' },
  permission: { type: 'boolean', text: 'The day has a note of a type that counts as permission to be away, or hours added by hand (leave, say)' },
  absentNoPermission: { type: 'boolean', text: 'Absent, with no permission on record' },
  restDay: { type: 'boolean', text: 'Not a working day for the person' },
  isSunday: { type: 'boolean', text: 'The day is a Sunday' },
  isHoliday: { type: 'boolean', text: 'The day is a public holiday' },
  isWeekday: { type: 'boolean', text: 'An ordinary working day' },
  shift: { type: 'string', text: 'The name of the shift, in quotes when you compare it: shift == "Night"' },
  department: { type: 'string', text: "The person's department" },
  branch: { type: 'string', text: "The person's branch" },
};
export const PREFIXES: Record<string, string> = { prev: 'The previous day the person was due to work (a Friday, on a Monday)', yesterday: 'The calendar day before' };
export const FUNCTIONS: Record<string, { args: [number, number]; text: string }> = {
  min: { args: [1, 8], text: 'min(a, b): the smaller' }, max: { args: [1, 8], text: 'max(a, b): the larger. max(0, x) stops a result going below nought' },
  if: { args: [3, 3], text: 'if(test, a, b): a when the test is true, else b' },
  round: { args: [2, 2], text: 'round(x, 15): to the nearest 15 minutes' }, floor: { args: [2, 2], text: 'floor(x, 15): down to a whole 15 minutes' }, ceil: { args: [2, 2], text: 'ceil(x, 15): up to a whole 15 minutes' },
  note: { args: [1, 1], text: 'note("AWOL"): the day has a note of the type with that code' },
  added: { args: [1, 1], text: 'added("LEAVE"): minutes added by hand that day in the hour category with that code' },
};

const near = (name: string, pool: string[]) => { const d = (a: string, b: string) => { const m = [...Array(a.length + 1)].map((_, i) => [i, ...Array(b.length).fill(0)]); for (let j = 1; j <= b.length; j++) m[0][j] = j; for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return m[a.length][b.length]; };
  const best = pool.map(p => [p, d(name.toLowerCase(), p.toLowerCase())] as const).sort((x, y) => x[1] - y[1])[0]; return best && best[1] <= Math.max(2, Math.floor(name.length / 3)) ? ` Did you mean ${best[0]}?` : ''; };
const split = (name: string) => { const i = name.indexOf('.'); return i < 0 ? { prefix: '', base: name } : { prefix: name.slice(0, i), base: name.slice(i + 1) }; };
const VAR_NAMES = Object.keys(DAY_VARS), canon = (n: string, pool: string[]) => pool.find(p => p.toLowerCase() === n.toLowerCase());

/** Checks names, the number of arguments and the kinds of value, without a day to work on. Returns the kind of value the formula gives. */
export function check(node: Node): 'number' | 'boolean' | 'string' {
  const want = (n: Node, type: string, what: string) => { const t = check(n); if (t !== type) throw new FormulaError(`${what} needs ${type === 'number' ? 'a number' : type === 'boolean' ? 'something that is true or false' : 'text'}, not ${t === 'number' ? 'a number' : t === 'boolean' ? 'true or false' : 'text'}`, (n as any).at ?? 0); };
  switch (node.k) {
    case 'num': return 'number'; case 'str': return 'string'; case 'bool': return 'boolean';
    case 'var': { const { prefix, base } = split(node.name); if (prefix && !canon(prefix, Object.keys(PREFIXES))) throw new FormulaError(`"${prefix}." is not known. Use prev. or yesterday.`, node.at); const v = canon(base, VAR_NAMES); if (!v) throw new FormulaError(`"${node.name}" is not known.${near(base, VAR_NAMES)}`, node.at); return DAY_VARS[v].type; }
    case 'un': if (node.op === 'not') { want(node.a, 'boolean', 'not'); return 'boolean'; } want(node.a, 'number', 'a minus sign'); return 'number';
    case 'bin': {
      if (node.op === 'and' || node.op === 'or') { want(node.a, 'boolean', node.op); want(node.b, 'boolean', node.op); return 'boolean'; }
      if (node.op === '==' || node.op === '!=') { const a = check(node.a), b = check(node.b); if (a !== b) throw new FormulaError('the two sides of a comparison must be the same kind of value', node.at); return 'boolean'; }
      want(node.a, 'number', `"${node.op}"`); want(node.b, 'number', `"${node.op}"`); return ['<', '<=', '>', '>='].includes(node.op) ? 'boolean' : 'number';
    }
    case 'call': {
      const { prefix, base } = split(node.name), fn = canon(base, Object.keys(FUNCTIONS)); if (!fn) throw new FormulaError(`"${node.name}(" is not a function that can be used.${near(base, Object.keys(FUNCTIONS))}`, node.at);
      if (prefix && !(canon(prefix, Object.keys(PREFIXES)) && (fn === 'note' || fn === 'added'))) throw new FormulaError(`"${node.name}" is not known`, node.at);
      const [lo, hi] = FUNCTIONS[fn].args; if (node.args.length < lo || node.args.length > hi) throw new FormulaError(`${fn}( ) takes ${lo === hi ? lo : `${lo} to ${hi}`} value${hi === 1 ? '' : 's'}: ${FUNCTIONS[fn].text}`, node.at);
      if (fn === 'if') { want(node.args[0], 'boolean', 'the test of if( )'); const a = check(node.args[1]), b = check(node.args[2]); if (a !== b) throw new FormulaError('the two results of if( ) must be the same kind of value', node.at); return a; }
      if (fn === 'note' || fn === 'added') { if (node.args[0].k !== 'str') throw new FormulaError(`${fn}( ) takes a code in quotes: ${FUNCTIONS[fn].text}`, node.at); return fn === 'note' ? 'boolean' : 'number'; }
      node.args.forEach(a => want(a, 'number', `${fn}( )`)); return 'number';
    }
  }
}

/** A day as a formula sees it. */
export interface DayFacts { vars: Record<string, Value>; notes: Set<string>; added: Map<string, number> }
export interface Facts { day: DayFacts; prev?: DayFacts; yesterday?: DayFacts }
const EMPTY: DayFacts = { vars: {}, notes: new Set(), added: new Map() };

/** Works a checked formula out for one day. */
export function evaluate(node: Node, f: Facts): Value {
  const of = (prefix: string) => { const p = canon(prefix, Object.keys(PREFIXES)); return (p === 'prev' ? f.prev : p === 'yesterday' ? f.yesterday : f.day) ?? EMPTY; };
  const num = (n: Node) => evaluate(n, f) as number;
  switch (node.k) {
    case 'num': case 'str': case 'bool': return node.v;
    case 'var': { const { prefix, base } = split(node.name), v = canon(base, VAR_NAMES)!, d = of(prefix); return d.vars[v] ?? (DAY_VARS[v].type === 'number' ? 0 : DAY_VARS[v].type === 'boolean' ? false : ''); }
    case 'un': return node.op === 'not' ? !evaluate(node.a, f) : -num(node.a);
    case 'bin': {
      if (node.op === 'and') return !!evaluate(node.a, f) && !!evaluate(node.b, f); if (node.op === 'or') return !!evaluate(node.a, f) || !!evaluate(node.b, f);
      const a = evaluate(node.a, f), b = evaluate(node.b, f), same = typeof a === 'string' && typeof b === 'string' ? a.trim().toLowerCase() === b.trim().toLowerCase() : a === b;
      switch (node.op) { case '==': return same; case '!=': return !same; case '<': return a < b; case '<=': return a <= b; case '>': return a > b; case '>=': return a >= b;
        case '+': return (a as number) + (b as number); case '-': return (a as number) - (b as number); case '*': return (a as number) * (b as number);
        case '/': if (b === 0) throw new FormulaError('this divides by nought', node.at); return (a as number) / (b as number); }
      throw new FormulaError('unknown operation', node.at);
    }
    case 'call': {
      const { prefix, base } = split(node.name), fn = canon(base, Object.keys(FUNCTIONS))!;
      if (fn === 'note') return of(prefix).notes.has(String((node.args[0] as any).v).toLowerCase());
      if (fn === 'added') return of(prefix).added.get(String((node.args[0] as any).v).toLowerCase()) ?? 0;
      if (fn === 'if') return evaluate(node.args[0], f) ? evaluate(node.args[1], f) : evaluate(node.args[2], f);
      if (fn === 'min') return Math.min(...node.args.map(num)); if (fn === 'max') return Math.max(...node.args.map(num));
      const x = num(node.args[0]), step = num(node.args[1]); if (!(step > 0)) throw new FormulaError(`${fn}( ) needs a step above nought`, node.at);
      return (fn === 'round' ? Math.round(x / step) : fn === 'floor' ? Math.floor(x / step + 1e-9) : Math.ceil(x / step - 1e-9)) * step;
    }
  }
}

/** Parses and checks a formula that must give a number (`quantity`) or true/false (`when`). */
export function compile(src: string, kind: 'quantity' | 'when'): Node {
  const node = parse(src), t = check(node);
  if (kind === 'quantity' && t !== 'number') throw new FormulaError('the quantity must work out to a number of minutes', 0);
  if (kind === 'when' && t !== 'boolean') throw new FormulaError('the condition must work out to true or false', 0);
  return node;
}

// ---- the rules

const BUCKETS = ['normal', 'overtime', 'sunday', 'holiday'] as const;
type Bucket = typeof BUCKETS[number];
export type Buckets = Record<Bucket | 'night', number>;
export interface PayRule {
  id: string; name: string; enabled: boolean;
  /** The hour category the minutes go to. */ categoryId: string;
  /** How many minutes, as a formula. Below nought counts as nought. */ quantity: string;
  /** When the rule applies, as a formula. Empty: always. */ when: string;
  /** move: the minutes are taken out of time the day already has, so the day's total stays the same. add: they are added on top, as an allowance. */ mode: 'move' | 'add';
  /** Where moved minutes are taken from. any: overtime first, then Sunday, public holiday and normal time. */ from: Bucket | 'any';
  /** The first day the rule applies to, YYYY-MM-DD. Earlier days are left as they were. */ validFrom: string;
  /** Free text: what the rule is for, in the client's own words. */ note?: string;
}
export interface PayScriptSettings { enabled: boolean; rules: PayRule[] }
export interface RuleOutcome { ruleId: string; name: string; category: string; applies: boolean; askedMin: number; minutes: number; mode: 'move' | 'add'; takenFrom: Partial<Record<Bucket, number>>; error?: string; skipped?: string }

const DATE = /^\d{4}-\d{2}-\d{2}$/, DAYMS = 86_400_000, LOOKBACK = 14;
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAYMS).toISOString().slice(0, 10);
const tidy = (v: unknown, n: number) => String(v ?? '').trim().slice(0, n);
const ORDER: Bucket[] = ['overtime', 'sunday', 'holiday', 'normal'];

export class PayScriptService {
  private svc: AccessService; private tna: TnaService; private hours: HourCategoryService; private notes?: NoteService;
  constructor(svc: AccessService, tna: TnaService, hours: HourCategoryService, notes?: NoteService) { this.svc = svc; this.tna = tna; this.hours = hours; this.notes = notes; }
  private get store() { return this.svc.store; }

  settings(tenant: string): PayScriptSettings { try { const v = JSON.parse(this.store.getSetting(tenant, 'tna.payscripts') ?? '{}'); return { enabled: v.enabled === true, rules: Array.isArray(v.rules) ? v.rules : [] }; } catch { return { enabled: false, rules: [] }; } }

  /** What can be used in a formula: for the screen, and for an assistant that drafts rules. */
  reference(tenant: string) {
    return { variables: Object.entries(DAY_VARS).map(([name, v]) => ({ name, type: v.type, text: v.text })), prefixes: Object.entries(PREFIXES).map(([name, text]) => ({ name, text })), functions: Object.entries(FUNCTIONS).map(([name, v]) => ({ name, text: v.text })),
      categories: this.hours.settings(tenant).categories.filter(c => !c.retired).map(c => ({ id: c.id, code: c.code, name: c.name, rate: c.rate })), noteTypes: (this.notes?.types(tenant) ?? []).filter(t => !t.retired).map(t => ({ code: t.code, name: t.name, permission: !!(t as any).permission })),
      examples: [
        { name: 'Everything over the standard hours, unless away without permission the working day before', quantity: 'max(0, worked - standard)', when: 'not prev.absentNoPermission' },
        { name: 'The first two hours of overtime', quantity: 'min(overtime, 2h)', when: '' },
        { name: 'Overtime beyond two hours on a Saturday', quantity: 'max(0, overtime - 2h)', when: 'dayOfWeek == 6' },
        { name: 'A 30 minute allowance for a full shift worked on time', quantity: '30m', when: 'present and late == 0 and early == 0 and worked >= standard' },
      ] };
  }

  /** Checks one draft rule's formulas. Never throws for a mistake in a formula: it says what is wrong and where. */
  check(input: any): { ok: boolean; errors: { field: 'quantity' | 'when'; message: string; at: number }[] } {
    const errors: { field: 'quantity' | 'when'; message: string; at: number }[] = [];
    for (const f of ['quantity', 'when'] as const) { const src = String(input?.[f] ?? '').trim(); if (!src) { if (f === 'quantity') errors.push({ field: f, message: 'a quantity is needed', at: 0 }); continue; } try { compile(src, f); } catch (e) { if (!(e instanceof FormulaError)) throw e; errors.push({ field: f, message: e.message, at: e.at }); } }
    return { ok: !errors.length, errors };
  }

  private clean(tenant: string, r: any, i: number, cur: Map<string, PayRule>, today: string): PayRule {
    const name = tidy(r?.name, 80), at = `rule ${i + 1}${name ? ` (${name})` : ''}`; if (!name) throw new HttpError(400, `${at}: a name is needed`);
    const cats = this.hours.settings(tenant).categories, cat = cats.find(c => c.id === r?.categoryId); if (!cat) throw new HttpError(400, `${at}: choose the hour category the hours go to`);
    const was = typeof r?.id === 'string' ? cur.get(r.id) : undefined; if (cat.retired && was?.categoryId !== cat.id) throw new HttpError(400, `${at}: ${cat.code} is retired: choose another category`);
    const quantity = tidy(r?.quantity, MAX_LEN), when = tidy(r?.when, MAX_LEN), c = this.check({ quantity, when }); if (!c.ok) throw new HttpError(400, `${at}: the ${c.errors[0].field === 'when' ? 'condition' : 'quantity'} is not right: ${c.errors[0].message}`);
    const mode = r?.mode === 'add' ? 'add' : 'move', from = r?.from === undefined || r?.from === 'any' ? 'any' : BUCKETS.includes(r.from) ? r.from as Bucket : undefined; if (!from) throw new HttpError(400, `${at}: hours are taken from overtime, normal, sunday, holiday or any`);
    const validFrom = r?.validFrom === undefined || r?.validFrom === '' ? was?.validFrom ?? today : String(r.validFrom); if (!DATE.test(validFrom) || Number.isNaN(Date.parse(validFrom))) throw new HttpError(400, `${at}: "applies from" is a date, YYYY-MM-DD`);
    const note = tidy(r?.note, 300);
    return { id: was?.id ?? randomUUID(), name, enabled: r?.enabled !== false, categoryId: cat.id, quantity, when, mode, from, validFrom, ...(note ? { note } : {}) };
  }

  /** Replaces the rules, in the order given. Every formula is checked first; nothing is saved if one is wrong. */
  set(tenant: string, input: any, actor: string, now = Date.now()): PayScriptSettings {
    if (!Array.isArray(input?.rules)) throw new HttpError(400, 'rules must be a list'); if (input.rules.length > 200) throw new HttpError(400, 'at most 200 rules');
    const before = this.settings(tenant), cur = new Map(before.rules.map(r => [r.id, r])), today = new Date(now).toISOString().slice(0, 10), names = new Set<string>();
    const rules = input.rules.map((r: any, i: number) => { const c = this.clean(tenant, r, i, cur, today); if (names.has(c.name.toLowerCase())) throw new HttpError(400, `the name ${c.name} is used twice`); names.add(c.name.toLowerCase()); return c; });
    const s = { enabled: input.enabled === undefined ? before.enabled : input.enabled === true, rules }; this.store.setSetting(tenant, 'tna.payscripts', JSON.stringify(s));
    const changed = rules.filter((r: PayRule) => JSON.stringify(cur.get(r.id)) !== JSON.stringify(r)).map((r: PayRule) => ({ name: r.name, quantity: r.quantity, when: r.when, mode: r.mode, from: r.from, validFrom: r.validFrom, enabled: r.enabled }));
    this.store.audit(tenant, actor, 'tna.payscripts', { enabled: s.enabled, rules: rules.length, changed, removed: before.rules.filter(r => !rules.some((n: PayRule) => n.id === r.id)).map(r => r.name) });
    return s;
  }

  // ---- working the rules out

  private facts(r: DayRow, person: { department?: string; branch?: string } | undefined, notes: Set<string>, permission: boolean, added: Map<string, number>): DayFacts {
    const dowN = new Date(r.date + 'T00:00:00Z').getUTCDay(), absent = r.status === 'absent', perm = permission || added.size > 0;
    return { notes, added, vars: { worked: r.workedMin, standard: r.scheduledMin, normal: r.normalMin, overtime: r.overtimeMin, sunday: r.sundayMin, holiday: r.holidayMin, night: r.nightMin ?? 0, late: r.lateMin, early: r.earlyMin, away: r.awayMin, breaks: r.breaks ?? 0, pendingOvertime: r.otPendingMin ?? 0, dayOfWeek: dowN,
      present: r.status === 'present' || r.status === 'worked_rest', absent, incomplete: r.status === 'incomplete', permission: perm, absentNoPermission: absent && !perm, restDay: r.dayType === 'rest', isSunday: dowN === 0, isHoliday: r.dayType === 'holiday', isWeekday: r.dayType === 'weekday',
      shift: r.shift ?? '', department: person?.department ?? '', branch: person?.branch ?? '' } };
  }

  /**
   * Everything the rules need for the days from `from` to `to`, with the days before them that `prev.` and `yesterday.` look back to.
   * `rows` are the timesheet rows of from..to if the caller already has them.
   */
  private context(tenant: string, from: string, to: string, now: number, rows?: DayRow[], personId?: string) {
    const back = addDays(from, -LOOKBACK), earlier = this.tna.timesheet(tenant, back, addDays(from, -1), personId, now), mine = rows ?? this.tna.timesheet(tenant, from, to, personId, now);
    const people = new Map(this.store.listPeople(tenant).map(p => [p.id, p])), types = new Map((this.notes?.types(tenant) ?? []).map(t => [t.code, t])), codes = new Map(this.hours.settings(tenant).categories.map(c => [c.id, c.code.toLowerCase()]));
    const notes = new Map<string, Set<string>>(), perm = new Set<string>(), added = new Map<string, Map<string, number>>();
    for (const n of this.notes?.list(tenant, back, to, personId ? { personId } : {}) ?? []) { const k = n.personId + '|' + n.date; if (!n.code) continue; (notes.get(k) ?? notes.set(k, new Set()).get(k)!).add(n.code.toLowerCase()); if ((types.get(n.code) as any)?.permission) perm.add(k); }
    for (const e of this.hours.entries(tenant, back, to, personId)) { const k = e.personId + '|' + e.date, code = codes.get(e.categoryId); if (!code) continue; const m = added.get(k) ?? added.set(k, new Map()).get(k)!; m.set(code, (m.get(code) ?? 0) + e.minutes); }
    const none = new Set<string>(), nothing = new Map<string, number>(), byDay = new Map<string, DayFacts>(), due = new Map<string, string[]>();
    for (const r of [...earlier, ...mine]) { const k = r.personId + '|' + r.date; byDay.set(k, this.facts(r, people.get(r.personId), notes.get(k) ?? none, perm.has(k), added.get(k) ?? nothing));
      if (r.status === 'present' || r.status === 'absent' || r.status === 'incomplete' || (r.dayType === 'weekday' && r.scheduledMin > 0 && r.status !== 'rest')) (due.get(r.personId) ?? due.set(r.personId, []).get(r.personId)!).push(r.date); }
    for (const l of due.values()) l.sort();
    const factsOf = (r: DayRow): Facts & { prevDate?: string } => { const l = due.get(r.personId) ?? []; let prevDate: string | undefined; for (let i = l.length - 1; i >= 0; i--) if (l[i] < r.date) { prevDate = l[i]; break; }
      return { day: byDay.get(r.personId + '|' + r.date)!, prev: prevDate ? byDay.get(r.personId + '|' + prevDate) : undefined, yesterday: byDay.get(r.personId + '|' + addDays(r.date, -1)), prevDate }; };
    return { rows: mine, factsOf };
  }

  private run(rules: { rule: PayRule; q: Node; w?: Node; category: string }[], date: string, f: Facts, b: Buckets): RuleOutcome[] {
    const out: RuleOutcome[] = [];
    for (const { rule, q, w, category } of rules) {
      const o: RuleOutcome = { ruleId: rule.id, name: rule.name, category, applies: false, askedMin: 0, minutes: 0, mode: rule.mode, takenFrom: {} }; out.push(o);
      if (date < rule.validFrom) { o.skipped = `applies from ${rule.validFrom}`; continue; }
      try {
        if (w && !evaluate(w, f)) continue; o.applies = true;
        const raw = evaluate(q, f) as number; o.askedMin = Number.isFinite(raw) ? Math.min(1440, Math.max(0, Math.round(raw))) : 0; if (!o.askedMin) continue;
        if (rule.mode === 'add') { o.minutes = o.askedMin; continue; }
        let left = o.askedMin; for (const k of rule.from === 'any' ? ORDER : [rule.from]) { const take = Math.min(left, b[k]); if (take > 0) { b[k] -= take; left -= take; o.takenFrom[k] = take; } }
        o.minutes = o.askedMin - left;
      } catch (e) { if (!(e instanceof FormulaError)) throw e; o.error = e.message; }
    }
    return out;
  }

  private compiled(tenant: string, extra?: PayRule) {
    const s = this.settings(tenant), cats = new Map(this.hours.settings(tenant).categories.map(c => [c.id, c])), list = [...s.rules.filter(r => r.enabled && r.id !== extra?.id), ...(extra ? [extra] : [])];
    return list.filter(r => cats.has(r.categoryId)).map(rule => ({ rule, q: compile(rule.quantity, 'quantity'), w: rule.when ? compile(rule.when, 'when') : undefined, category: cats.get(rule.categoryId)!.code }));
  }

  /**
   * For hour categories: a function that takes a day's row and its minutes by kind of time, takes moved minutes out of them,
   * and returns the minutes for each category. Undefined when there is nothing to apply.
   */
  applier(tenant: string, from: string, to: string, now: number, rows: DayRow[]): ((r: DayRow, b: Buckets) => Record<string, number>) | undefined {
    if (!this.settings(tenant).enabled) return undefined; const rules = this.compiled(tenant).filter(x => x.rule.validFrom <= to); if (!rules.length) return undefined;
    const ctx = this.context(tenant, from, to, now, rows);
    return (r, b) => { const out: Record<string, number> = {}; if (r.status === 'future') return out; for (const o of this.run(rules, r.date, ctx.factsOf(r), b)) if (o.minutes) out[rules.find(x => x.rule.id === o.ruleId)!.rule.categoryId] = (out[rules.find(x => x.rule.id === o.ruleId)!.rule.categoryId] ?? 0) + o.minutes; return out; };
  }

  /**
   * Tries the rules on one person's day and shows the working: what the formulas saw, what each rule did, and the day's minutes
   * before and after. With `draft`, that rule is tried as well (in place of the saved rule with the same id), saved or not, and
   * whether or not the rules are switched on. Nothing is changed.
   */
  tryOut(tenant: string, input: any, now = Date.now()) {
    const personId = String(input?.personId ?? ''), date = String(input?.date ?? ''); if (!DATE.test(date)) throw new HttpError(400, 'choose a day'); if (!this.store.listPeople(tenant).some(p => p.id === personId)) throw new HttpError(404, 'no such person');
    let draft: PayRule | undefined; if (input?.draft) { const c = this.check(input.draft); if (!c.ok) throw new HttpError(400, `the ${c.errors[0].field === 'when' ? 'condition' : 'quantity'} is not right: ${c.errors[0].message}`);
      const cats = this.hours.settings(tenant).categories, cat = cats.find(x => x.id === input.draft.categoryId); if (!cat) throw new HttpError(400, 'choose the hour category the hours go to');
      draft = { id: typeof input.draft.id === 'string' && input.draft.id ? input.draft.id : 'draft', name: tidy(input.draft.name, 80) || 'This rule', enabled: true, categoryId: cat.id, quantity: tidy(input.draft.quantity, MAX_LEN), when: tidy(input.draft.when, MAX_LEN), mode: input.draft.mode === 'add' ? 'add' : 'move', from: BUCKETS.includes(input.draft.from) ? input.draft.from : 'any', validFrom: '0000-01-01' }; }
    const ctx = this.context(tenant, date, date, now, undefined, personId), row = ctx.rows.find(r => r.personId === personId && r.date === date); if (!row) throw new HttpError(404, 'this person has no timesheet for that day: are they on time and attendance?');
    const f = ctx.factsOf(row), before: Buckets = { normal: row.normalMin, overtime: row.overtimeMin, sunday: row.sundayMin, holiday: row.holidayMin, night: row.nightMin ?? 0 }, after = { ...before };
    const results = this.run(this.compiled(tenant, draft), date, f, after), show = (d?: DayFacts): (Record<string, any> & { notes: string[]; added: Record<string, number> }) | null => d ? { ...d.vars, notes: [...d.notes], added: Object.fromEntries(d.added) } : null;
    return { person: row.name, date, status: row.status, day: show(f.day), prevDate: f.prevDate ?? null, prev: show(f.prev), yesterday: show(f.yesterday), before, after, results, rulesOn: this.settings(tenant).enabled };
  }
}
