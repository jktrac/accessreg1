// One card, two ways of writing its number.
//  - Uni-Ubi terminals (and this system's records) write it as a decimal number: 3207779226.
//  - VIRDI terminals write the same card as 8 hexadecimal characters with the bytes the other way round: 9AD332BF.
// (0xBF32D39A is 3207779226.) Checked with one card on one Uface5 and one UBio-X Face Pro, Dec 2026.
// The number on a person's record is kept as typed; each driver converts on the way to and from its terminals.
const MAX = 0xffffffff;
const swap = (hex8: string) => hex8.match(/../g)!.reverse().join('');
const tidy = (v: string) => v.replace(/[\s:-]/g, '');

/** A card number as a VIRDI terminal writes it, or undefined when it cannot be turned into that form. `0x` in front says "this is already the VIRDI form" for a number with no letters in it. */
export function cardAsVirdi(v: string): string | undefined {
  const t = tidy(v);
  if (/^0x[0-9a-f]{8}$/i.test(t)) return t.slice(2).toUpperCase();
  if (/^[0-9a-f]{8}$/i.test(t) && /[a-f]/i.test(t)) return t.toUpperCase();
  if (/^\d{1,10}$/.test(t) && Number(t) <= MAX) return swap(Number(t).toString(16).padStart(8, '0')).toUpperCase();
  return undefined;
}
/** A card number as a Uni-Ubi terminal writes it (decimal), or undefined when it cannot be turned into that form. */
export function cardAsDecimal(v: string): string | undefined {
  const t = tidy(v);
  if (/^0x[0-9a-f]{8}$/i.test(t)) return String(parseInt(swap(t.slice(2)), 16));
  if (/^[0-9a-f]{8}$/i.test(t) && /[a-f]/i.test(t)) return String(parseInt(swap(t), 16));
  if (/^\d+$/.test(t)) return t;                                    // already a decimal number: sent as typed, leading zeros and all
  return undefined;
}
/** What a VIRDI terminal reported (always its own form, letters or not), as the decimal number kept on file. */
export function virdiToDecimal(hex: string): string { return /^[0-9a-f]{8}$/i.test(hex) ? String(parseInt(swap(hex), 16)) : hex; }
