/** Is this a usable IANA time zone name (e.g. Africa/Johannesburg)? */
export function isTimeZone(z: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return /^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+)+$|^UTC$/.test(z); } catch { return false; }
}
/** Minutes ahead of UTC that a time zone is at this moment (handles daylight saving). */
export function zoneOffsetMinutes(z: string, at = new Date()): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: z, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(at).map(x => [x.type, Number(x.value)]));
  return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - at.getTime()) / 60_000);
}
