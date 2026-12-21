// The supplier's tool for licence keys. Run with:  node scripts/licence-key.ts <command> ...
//
//   keygen [--out DIR]
//       Makes the key pair, once. licence-private.pem stays with the supplier, somewhere safe and never on a customer's server.
//       licence-public.pem goes beside package.json on every installation (or its contents into ACCESSCTL_LICENCE_PUBLIC_KEY).
//
//   sign --private licence-private.pem --customer "Acme Mining" --platform standard [--access enterprise] [--time basic] [--shift standard] [--people 500] [--terminals 20]
//        (Platform: standard, enterprise or global; Basic is hosted only. Access Register: basic, standard, enterprise. Time Register: basic, standard. Shift Register: standard.)
//        The older form, --level enterprise, still works.
//        [--until 2027-12-31] [--term annual|monthly] [--ai] [--install A1B2-C3D4-E5F6] [--tenant acme] [--features tna,pdf,...]
//       Prints a key for the customer to enter under Settings > Licence key.
//
//   show --public licence-public.pem --key ARL1....
//       Checks a key and prints what is in it.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { newKeyPair, signLicence, verifyLicence, readPublicKey } from '../src/licence-key.ts';
import { checkProducts } from '../src/licence.ts';

const [cmd, ...rest] = process.argv.slice(2), opt: Record<string, string> = {};
for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) { const k = rest[i].slice(2), v = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : 'true'; opt[k] = v; }
const need = (k: string) => { if (!opt[k]) { console.error(`missing --${k}`); process.exit(2); } return opt[k]; };
const num = (k: string) => opt[k] === undefined ? null : (() => { const n = Number(opt[k]); if (!Number.isInteger(n) || n < 0) { console.error(`--${k} must be a whole number`); process.exit(2); } return n; })();

try {
  if (cmd === 'keygen') {
    const dir = opt.out ?? '.', priv = join(dir, 'licence-private.pem'), pub = join(dir, 'licence-public.pem');
    if (existsSync(priv)) { console.error(`${priv} already exists. A new pair would make every key issued so far worthless; move the old one away first if that is what you want.`); process.exit(1); }
    const k = newKeyPair(); writeFileSync(priv, k.privatePem, { mode: 0o600 }); writeFileSync(pub, k.publicPem);
    console.log(`Wrote ${priv}  (keep this secret and backed up; never put it on a customer's server)\nWrote ${pub}   (goes on every installation, beside package.json)`);
  } else if (cmd === 'sign') {
    const products = opt.platform ? checkProducts(Object.fromEntries(['platform', 'access', 'time', 'shift'].filter(k => opt[k]).map(k => [k, opt[k]]))) : undefined;
    const key = signLicence({ customer: need('customer'), level: (products ? 'products' : need('level')) as never, products, maxPeople: num('people'), maxDevices: num('terminals'), validTo: opt.until, term: (opt.term as never) ?? 'annual', ai: opt.ai === 'true' || undefined,
      installId: opt.install, tenant: opt.tenant, features: opt.features ? opt.features.split(',').map(s => s.trim()).filter(Boolean) : undefined }, readFileSync(need('private'), 'utf8'));
    console.log(key);
  } else if (cmd === 'show') {
    console.log(JSON.stringify(verifyLicence(need('key'), [readPublicKey(readFileSync(need('public'), 'utf8'))]), null, 2));
  } else { console.error('Commands: keygen, sign, show. See the top of scripts/licence-key.ts.'); process.exit(2); }
} catch (e: any) { console.error(e.message); process.exit(1); }
