// Signed licence keys, for installations the supplier does not run itself (on-premises).
//
// The supplier keeps a private key and signs a small licence with it: who it is for, the level, the limits, the end date.
// The installation holds only the matching public key, so it can check a key but nobody at the customer can make or alter one.
// Ed25519 signatures, from Node's own crypto.
//
//   key = "ARL1." + base64url(JSON licence) + "." + base64url(signature over the first two parts)
import { createPublicKey, createPrivateKey, generateKeyPairSync, sign, verify, randomUUID, type KeyObject } from 'node:crypto';

export interface KeyLicence {
  /** Format version. */ v: 1; /** The key's own number, for the supplier's records. */ id: string;
  customer: string; level: 'basic' | 'standard' | 'enterprise' | 'tr_business' | 'tr_plus' | 'flexible' | 'products';
  /** From v0.116: the level of the Platform and of each add-on product, e.g. { platform: 'standard', access: 'enterprise', time: 'basic' }. `level` is then 'products'. */ products?: Record<string, string>;
  /** Global Flexible: the modules. For the fixed levels, leave out. */ features?: string[];
  maxPeople: number | null; maxDevices: number | null;
  /** Last day it is valid, YYYY-MM-DD. Absent: no end date. */ validTo?: string; term?: 'monthly' | 'annual';
  /** The supplier's half of the AI double knock. */ ai?: boolean;
  /** Only for this installation (the ID shown on its licence screen). Absent: any installation. */ installId?: string;
  /** Only for the account of this name. Absent: any account. */ tenant?: string;
  issuedAt: string;
}
const PREFIX = 'ARL1', b64 = (b: Buffer) => b.toString('base64url');
export class KeyError extends Error {}

export function newKeyPair(): { publicPem: string; privatePem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}
export function signLicence(input: Omit<KeyLicence, 'v' | 'id' | 'issuedAt'> & { id?: string; issuedAt?: string }, privatePem: string): string {
  if (input.level === 'basic' || input.products?.platform === 'basic') throw new Error('Basic is a hosted level: no licence key is made for it.');
  const lic: KeyLicence = { v: 1, id: input.id ?? randomUUID(), ...input, issuedAt: input.issuedAt ?? new Date().toISOString() };
  const problem = shapeProblem(lic); if (problem) throw new KeyError(problem);
  const body = `${PREFIX}.${b64(Buffer.from(JSON.stringify(lic)))}`;
  return `${body}.${b64(sign(null, Buffer.from(body), createPrivateKey(privatePem)))}`;
}
function shapeProblem(l: any): string | undefined {
  if (!l || l.v !== 1) return 'this key is in a format this version does not know';
  if (typeof l.customer !== 'string' || !l.customer.trim()) return 'the key names no customer';
  if (l.level === 'products') { if (!l.products || typeof l.products !== 'object' || typeof l.products.platform !== 'string' || !Object.values(l.products).every(v => typeof v === 'string')) return 'the key names no products'; }
  else if (!['basic', 'standard', 'enterprise', 'tr_business', 'tr_plus', 'flexible'].includes(l.level)) return 'the key has no valid level';
  if (l.features !== undefined && (!Array.isArray(l.features) || !l.features.every((f: unknown) => typeof f === 'string'))) return 'the key\'s list of modules is not valid';
  for (const k of ['maxPeople', 'maxDevices']) if (!(l[k] === null || (Number.isInteger(l[k]) && l[k] >= 0))) return 'the key\'s limits are not valid';
  if (l.validTo !== undefined && !/^\d{4}-\d\d-\d\d$/.test(l.validTo)) return 'the key\'s end date is not valid';
  return undefined;
}
/** Read a public key as given in a setting: a PEM block, or the bare base64 from inside one. */
export function readPublicKey(text: string): KeyObject {
  const t = text.trim().replace(/\\n/g, '\n');
  try { return createPublicKey(t.includes('BEGIN') ? t : `-----BEGIN PUBLIC KEY-----\n${t}\n-----END PUBLIC KEY-----\n`); } catch { throw new KeyError('the licence public key of this installation could not be read'); }
}
/** Check a key's signature and shape. Says why when it is not good. Whether it has run out, or is for another installation, is the caller's to judge. */
export function verifyLicence(key: string, publicKeys: KeyObject[]): KeyLicence {
  const parts = String(key ?? '').replace(/\s+/g, '').split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) throw new KeyError('That is not a TracRegisterOne licence key. A key starts with "ARL1." and has three parts.');
  const body = Buffer.from(`${parts[0]}.${parts[1]}`); let sig: Buffer; try { sig = Buffer.from(parts[2], 'base64url'); } catch { throw new KeyError('The key is damaged. Copy it again, all of it.'); }
  if (!publicKeys.some(k => { try { return verify(null, body, k, sig); } catch { return false; } })) throw new KeyError('The key is not valid: it was changed, cut short, or was not issued by your supplier.');
  let lic: any; try { lic = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { throw new KeyError('The key is damaged. Copy it again, all of it.'); }
  const problem = shapeProblem(lic); if (problem) throw new KeyError(problem[0].toUpperCase() + problem.slice(1) + '.');
  return lic as KeyLicence;
}
