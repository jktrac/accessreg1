import { HttpError } from './service.ts';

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
  if (body.lastName !== undefined) { if (typeof body.lastName !== 'string' || body.lastName.length > 80) throw new HttpError(400, 'lastName must be text of at most 80 characters'); out.lastName = body.lastName.trim(); }
  if (out.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(out.email))) throw new HttpError(400, 'email does not look like an email address');
  const pick = (k: string, allowed: string[]) => { if (body[k] === undefined) return; if (!allowed.includes(body[k])) throw new HttpError(400, `${k} must be one of: ${allowed.join(', ')}`); out[k] = body[k]; };
  pick('kind', ['employee', 'contractor', 'visitor']); pick('status', ['active', 'suspended', 'inactive', 'blacklist']);
  for (const k of ['activeFrom', 'expiresAt']) {
    if (body[k] === undefined) continue;
    if (body[k] === null || body[k] === '') { out[k] = undefined; continue; }
    if (typeof body[k] !== 'string' || !Number.isFinite(Date.parse(body[k]))) throw new HttpError(400, `${k} must be a date`);
    out[k] = new Date(body[k]).toISOString();
  }
  for (const k of ['antiPassback', 'tna']) if (body[k] !== undefined) { if (typeof body[k] !== 'boolean') throw new HttpError(400, `${k} must be true or false`); out[k] = body[k]; }
  if (body.accessGroupIds !== undefined) { if (!Array.isArray(body.accessGroupIds) || !body.accessGroupIds.every((g: unknown) => typeof g === 'string')) throw new HttpError(400, 'accessGroupIds must be a list'); out.accessGroupIds = body.accessGroupIds; }
  if (body.permits !== undefined) {
    if (!Array.isArray(body.permits) || !body.permits.every((x: any) => x && typeof x.type === 'string' && typeof x.expiresAt === 'string' && Number.isFinite(Date.parse(x.expiresAt)))) throw new HttpError(400, 'permits must be a list of { type, expiresAt }');
    out.permits = body.permits.map((x: any) => ({ type: x.type, expiresAt: x.expiresAt }));
  }
  return out;
}
