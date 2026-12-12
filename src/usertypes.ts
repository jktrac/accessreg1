// The fixed user types every account has, beside the user types a client makes for itself (roles.ts).
//
// In a client's account:   Tenant (account owner) · System admin · System operator · Receptionist · System user · System support · Security guard · Host
// On the supplier's side:  Platform owner · Platform administrator · Platform technician   (accounts in the platform tenant only)
//
// Each fixed type is a base rank (what the server's admin checks see) plus, for the narrower ones, the screens it may use.
import { AREAS, type Access } from './roles.ts';

export interface FixedType { label: string; /** What the stored account counts as wherever only the rank matters. */ rank: 'viewer' | 'operator' | 'admin'; about: string; access?: Access; /** Tied to one person on file, and limited to that person's own visitors. */ host?: boolean; platform?: 'owner' | 'admin' | 'tech' }
const screens = (on: Access): Access => Object.fromEntries(Object.keys(AREAS).map(k => [k, on[k] ?? '']));

export const TENANT_TYPES: Record<string, FixedType> = {
  owner: { label: 'Tenant (account owner)', rank: 'admin', about: 'Everything in the account. One per account; other admins cannot remove or change this account.' },
  admin: { label: 'System admin', rank: 'admin', about: 'Everything in the account, except removing or changing the account owner.' },
  operator: { label: 'System operator', rank: 'operator', about: 'People, terminals, access, visitors and reports. No settings and no user accounts.' },
  receptionist: { label: 'Receptionist', rank: 'operator', about: 'Books visitors, checks them in and out, and can look people up. Nothing else.', access: screens({ dashboard: 'v', people: 'v', visitors: 'vae' }) },
  viewer: { label: 'System user', rank: 'viewer', about: 'Sees every screen and can run and download reports. Changes nothing.' },
  support: { label: 'System support', rank: 'operator', about: 'Terminals (settings and clock included), sync and events, to keep the equipment running. No people records, visitors or reports.', access: screens({ dashboard: 'v', devices: 've', sync: 've', events: 'v', access: 'v', emap: 'v', alarms: 've' }) },
  guard: { label: 'Security guard', rank: 'operator', about: 'Watches the e-map and the alarm panel, responds to alarms and records what happened. Sees events and the dashboard. Nothing else.', access: screens({ dashboard: 'v', events: 'v', emap: 'v', alarms: 've' }) },
  host: { label: 'Host', rank: 'operator', about: 'A person who receives visitors: sees and books only their own visitors.', access: screens({ visitors: 'vae' }), host: true },
};
export const PLATFORM_TYPES: Record<string, FixedType> = {
  'platform-owner': { label: 'Platform owner', rank: 'admin', platform: 'owner', about: 'Everything: clients, licences, the level table and the platform\'s own user accounts.' },
  'platform-admin': { label: 'Platform administrator', rank: 'admin', platform: 'admin', about: 'Creates clients and sets and renews licences. Not the level table, and not platform user accounts.' },
  // stored as a viewer, so nothing that looks only at the stored rank ever treats a technician as someone who may change things
  'platform-tech': { label: 'Platform technician', rank: 'viewer', platform: 'tech', about: 'Sees everything on the platform side, settings included. Changes nothing.' },
};
export const fixedType = (id: string): FixedType | undefined => TENANT_TYPES[id] ?? PLATFORM_TYPES[id];
/** The words an account's type is shown by. */
export const typeLabel = (rec: { role: string; type?: string }, customName?: string) => customName ?? fixedType(rec.type ?? rec.role)?.label ?? rec.role;
