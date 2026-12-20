import { HttpError } from './service.ts';
import { messagingList } from './messaging.ts';

/**
 * The only person fields a caller may set, each checked. Tenant, id, visitor ID hashes and internal flags can never be set from outside.
 * Fields that are absent are left as they are; an empty string or null clears an optional field.
 */
export function personFields(body: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const text = (k: string, max: number, required = false) => {
    if (body[k] === undefined) return;
    if (body[k] === null || body[k] === '') { if (required) throw new HttpError(400, `${k} cannot be empty`); out[k] = undefined; return; }
    if (typeof body[k] !== 'string' || body[k].length > max) throw new HttpError(400, `${k} must be text of at most ${max} characters`);
    out[k] = body[k].trim();
    if (required && !out[k]) throw new HttpError(400, `${k} cannot be empty`);
  };
  text('firstName', 80, true); text('employeeNo', 40); text('email', 120); text('phone', 40); text('company', 120); text('shiftId', 64);
  text('title', 20); text('knownAs', 80); text('idNumber', 40); text('passportNumber', 40); text('nationality', 60); text('address', 300); text('notes', 1000);
  text('branch', 80); text('department', 80); text('costCentre', 40); text('region', 80); text('division', 80); text('workGroup', 80); text('supervisor', 80); text('extension', 20); text('position', 80); text('occupation', 80); text('mealCode', 20);
  if (body.empCategory !== undefined) { if (body.empCategory === null || body.empCategory === '') out.empCategory = undefined; else if (!['permanent', 'permanent_pt', 'part_time', 'casual', 'seasonal'].includes(body.empCategory)) throw new HttpError(400, 'empCategory must be permanent, permanent_pt, part_time, casual or seasonal'); else out.empCategory = body.empCategory; }
  if (body.userNo !== undefined) { if (body.userNo === null || body.userNo === '') out.userNo = undefined; else if (!/^\d{1,10}$/.test(String(body.userNo))) throw new HttpError(400, 'userNo must be up to 10 digits'); else out.userNo = String(body.userNo); }
  if (body.gender !== undefined) { if (body.gender === null || body.gender === '') out.gender = undefined; else if (!['M', 'F', 'Other'].includes(body.gender)) throw new HttpError(400, 'gender must be M, F or Other'); else out.gender = body.gender; }
  if (body.dateOfBirth !== undefined) {
    if (body.dateOfBirth === null || body.dateOfBirth === '') out.dateOfBirth = undefined;
    else {
      const d = String(body.dateOfBirth), t = Date.parse(d + 'T00:00:00Z');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== d || t > Date.now() || d < '1900-01-01') throw new HttpError(400, 'dateOfBirth must be a real past date, YYYY-MM-DD');
      out.dateOfBirth = d;
    }
  }
  if (body.skills !== undefined) {
    if (!Array.isArray(body.skills) || body.skills.length > 30 || !body.skills.every((x: unknown) => typeof x === 'string' && x.trim() && x.length <= 40)) throw new HttpError(400, 'skills must be a list of up to 30 short names');
    out.skills = [...new Set(body.skills.map((x: string) => x.trim()))];
  }
  if (body.payRate !== undefined) { if (body.payRate === null || body.payRate === '') out.payRate = undefined; else if (typeof body.payRate !== 'number' || !(body.payRate >= 0 && body.payRate <= 1_000_000)) throw new HttpError(400, 'payRate must be a number from 0 to 1,000,000'); else out.payRate = Math.round(body.payRate * 100) / 100; }
  if (body.lastName !== undefined) { if (typeof body.lastName !== 'string' || body.lastName.length > 80) throw new HttpError(400, 'lastName must be text of at most 80 characters'); out.lastName = body.lastName.trim(); }
  if (out.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(out.email))) throw new HttpError(400, 'email does not look like an email address');
  const pick = (k: string, allowed: string[]) => { if (body[k] === undefined) return; if (!allowed.includes(body[k])) throw new HttpError(400, `${k} must be one of: ${allowed.join(', ')}`); out[k] = body[k]; };
  pick('kind', ['employee', 'contractor', 'visitor']); pick('status', ['active', 'suspended', 'inactive', 'blacklist']);   // 'deleted' is set only by deleting
  for (const k of ['activeFrom', 'expiresAt']) {
    if (body[k] === undefined) continue;
    if (body[k] === null || body[k] === '') { out[k] = undefined; continue; }
    if (typeof body[k] !== 'string' || !Number.isFinite(Date.parse(body[k]))) throw new HttpError(400, `${k} must be a date`);
    out[k] = new Date(body[k]).toISOString();
  }
  if (body.messaging !== undefined) out.messaging = messagingList(body.messaging);
  text('hostGroupId', 64);
  if (body.hostPin !== undefined) { if (body.hostPin === null || body.hostPin === '') out.hostPin = undefined; else if (!/^\d{4}$/.test(String(body.hostPin))) throw new HttpError(400, 'the host ID must be exactly 4 digits'); else out.hostPin = String(body.hostPin); }
  for (const k of ['antiPassback', 'tna', 'apbExempt', 'canHost', 'whatsappOptIn', 'neverAutoSuspend']) if (body[k] !== undefined) { if (typeof body[k] !== 'boolean') throw new HttpError(400, `${k} must be true or false`); out[k] = body[k]; }
  if (body.accessGroupIds !== undefined) { if (!Array.isArray(body.accessGroupIds) || !body.accessGroupIds.every((g: unknown) => typeof g === 'string')) throw new HttpError(400, 'accessGroupIds must be a list'); out.accessGroupIds = body.accessGroupIds; }
  if (body.permits !== undefined) {
    if (!Array.isArray(body.permits) || !body.permits.every((x: any) => x && typeof x.type === 'string' && typeof x.expiresAt === 'string' && Number.isFinite(Date.parse(x.expiresAt)))) throw new HttpError(400, 'permits must be a list of { type, expiresAt }');
    if (body.permits.length > 60) throw new HttpError(400, 'at most 60 certificates and permits per person');
    out.permits = body.permits.map((x: any) => ({ type: String(x.type).trim().slice(0, 60), expiresAt: new Date(Date.parse(x.expiresAt)).toISOString(), ...(typeof x.ref === 'string' && x.ref.trim() ? { ref: x.ref.trim().slice(0, 60) } : {}), ...(typeof x.issuedAt === 'string' && /^\d{4}-\d\d-\d\d$/.test(x.issuedAt) ? { issuedAt: x.issuedAt } : {}) })).filter((x: any) => x.type);
  }
  return out;
}
