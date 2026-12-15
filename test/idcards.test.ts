import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { createApi } from '../src/api/server.ts';
import { IdCardService, RETOUCH_PROMPT } from '../src/idcards.ts';
import { PrivacyService } from '../src/privacy.ts';

const T = 'acme', PW = 'Correct-Horse-Battery-9';
const jpeg = (fill: number, n = 3000) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, fill)]).toString('base64');

test('ID cards: the design is the customer\'s choice, a card carries the chosen details, and a retouched photo is used only with agreement and approval', async t => {
  const store = new Store(':memory:', 'secret-key-for-id-card-tests'), svc = new AccessService(store, { async driverFor() { throw new Error('none'); } } as any, [1]), auth = new AuthService(store), ic = new IdCardService(svc);
  await auth.createAdmin(T, 'boss', PW, 'admin', 'system', { owner: true }); await auth.createAdmin(T, 'oper', PW, 'operator'); await auth.createAdmin(T, 'look', PW, 'viewer');
  const server = createApi(svc, { auth, idcards: ic, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (tok: string | undefined, m: string, p: string, body?: any) => { const r = await fetch(`${base}/api/${p}`, { method: m, headers: { ...(tok ? { authorization: 'Bearer ' + tok } : {}), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json().catch(() => ({})) as any }; };
  const login = async (u: string) => (await call(undefined, 'POST', 'login', { tenant: T, username: u, password: PW })).json.token as string;
  const boss = await login('boss'), oper = await login('oper'), look = await login('look');
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Test', userNo: '1001', department: 'Stores', company: 'Acme', occupation: 'Picker', expiresAt: '2027-06-30T21:59:59.000Z' });
  const bob = svc.savePerson(T, { firstName: 'Bob', lastName: 'Nophoto', kind: 'contractor' });
  svc.setPhoto(T, ann.id, jpeg(1));

  // the design: four to choose from, a colour, and which details show; set by an admin only
  const first = (await call(look, 'GET', 'idcards')).json; assert.deepEqual(Object.keys(first.templates), ['classic', 'bold', 'minimal', 'portrait', 'banner', 'sidebar', 'frame', 'dark', 'lanyard', 'solid']); assert.equal(Object.values(first.templates).filter((x: any) => x.portrait).length, 3);
  assert.deepEqual([first.settings.font, first.settings.photoScale, first.settings.headingSize, first.settings.nameSize, first.settings.textSize], ['Arial', 100, 10, 12, 7.5]); assert.ok(first.fonts.Georgia && first.sizes.photoScale.max === 140); assert.equal(first.settings.template, 'classic'); assert.equal(first.settings.retouch.enabled, false); assert.ok(first.fields.qr);
  assert.equal((await call(oper, 'POST', 'idcards/settings', { template: 'bold' })).status, 403);
  for (const bad of [{ template: 'nope' }, { accent: 'red' }, { fields: ['shoe size'] }, { fields: ['department'] }, { font: 'Comic Papyrus' }, { photoScale: 300 }, { nameSize: 2 }, { textSize: 'big' }, { logoScale: 10 }, { logoScale: 305 }, { qrScale: 500 }, { kindSize: 20 }, { kinds: { visitor: { template: 'nope' } } }, { kinds: { contractor: { accent: 'orange' } } }]) assert.equal((await call(boss, 'POST', 'idcards/settings', bad)).status, 400);
  const set = (await call(boss, 'POST', 'idcards/settings', { template: 'portrait', accent: '#AA2200', fields: ['photo', 'name', 'userNo', 'department', 'qr'], heading: 'Acme Mining', improve: false })).json;
  assert.deepEqual([set.template, set.accent, set.fields.length, set.heading, set.improve], ['portrait', '#aa2200', 5, 'Acme Mining', false]);
  const sized = (await call(boss, 'POST', 'idcards/settings', { template: 'lanyard', font: 'Georgia', photoScale: 120, logoScale: 150, qrScale: 80, headingSize: 9, nameSize: 14.2, textSize: 8 })).json; assert.deepEqual([sized.logoScale, sized.qrScale, first.settings.logoScale, first.settings.qrScale], [150, 80, 100, 100]);
  assert.deepEqual([sized.template, sized.font, sized.photoScale, sized.headingSize, sized.nameSize, sized.textSize, sized.accent], ['lanyard', 'Georgia', 120, 9, 14, 8, '#aa2200'], 'sizes are kept to half points, and what was not sent stays');

  // the label's own size, a logo up to 300 %, and each type of person in its own design and colour
  assert.deepEqual([first.settings.kindSize, first.settings.byKind, first.sizes.logoScale.max, Object.keys(first.kinds)], [6.5, false, 300, ['employee', 'contractor', 'visitor']]);
  const typed = (await call(boss, 'POST', 'idcards/settings', { kindSize: 9, logoScale: 300, byKind: true, kinds: { visitor: { template: 'solid', accent: '#00AA55' } } })).json;
  assert.deepEqual([typed.kindSize, typed.logoScale, typed.byKind, typed.kinds.visitor, typed.kinds.employee], [9, 300, true, { template: 'solid', accent: '#00aa55' }, { template: '', accent: '' }], 'a type not sent keeps its look');
  assert.equal((await call(boss, 'POST', 'idcards/settings', { template: 'lanyard' })).json.kinds.visitor.template, 'solid', 'saving something else leaves the types alone');

  // what goes on the cards asked for
  const cards = (await call(oper, 'POST', 'idcards/cards', { ids: [ann.id, bob.id, 'nobody'] })).json; assert.equal(cards.length, 2);
  assert.deepEqual([cards[0].name, cards[0].userNo, cards[0].kind, cards[0].department, cards[0].company, cards[0].occupation, cards[0].validTo, cards[0].photo, cards[0].photoType, cards[0].retouched], ['Ann Test', '1001', 'Employee', 'Stores', 'Acme', 'Picker', '2027-06-30', jpeg(1), 'image/jpeg', false]);
  assert.match(cards[0].qr, /^<svg /); assert.deepEqual([cards[1].kind, cards[1].photo, cards[1].photoType], ['Contractor', null, null]);
  assert.equal((await call(oper, 'POST', 'idcards/cards', { ids: [] })).status, 400);

  // photo retouch: off until an admin switches it on with the image service's key, which is kept sealed and never sent back
  assert.match((await call(oper, 'POST', `people/${ann.id}/card-photo/retouch`, { consent: true })).json.error, /switched off/);
  assert.match((await call(boss, 'POST', 'idcards/settings', { retouch: { enabled: true } })).json.error, /needs the key/);
  assert.match((await call(boss, 'POST', 'idcards/settings', { retouch: { enabled: true, url: 'http://plain.example/v1', key: 'k' } })).json.error, /https/);
  const on = (await call(boss, 'POST', 'idcards/settings', { retouch: { enabled: true, key: 'sk-test-123' } })).json; assert.deepEqual(on.retouch, { enabled: true, url: 'https://api.openai.com/v1/images/edits', model: 'gpt-image-1', hasKey: true });
  assert.ok(!JSON.stringify(on).includes('sk-test-123')); assert.ok(!store.getSetting(T, 'idcards.key')!.includes('sk-test-123'));

  // the image service, stood in for here: it must be sent the real photo, the fixed instruction and the key
  const sent: any[] = []; let answer: () => Response = () => new Response(JSON.stringify({ data: [{ b64_json: jpeg(9, 5000) }] }), { status: 200 });
  ic.allowed = async () => undefined;
  ic.fetch = (async (url: any, init: any) => { const f = init.body as FormData, img = f.get('image[]') as Blob; sent.push({ url: String(url), auth: init.headers.authorization, model: f.get('model'), prompt: f.get('prompt'), image: Buffer.from(await img.arrayBuffer()).toString('base64') }); return answer(); }) as any;
  assert.match((await call(oper, 'POST', `people/${ann.id}/card-photo/retouch`, {})).json.error, /must agree first/); assert.equal(sent.length, 0, 'nothing leaves without the person\'s agreement');
  assert.match((await call(oper, 'POST', `people/${bob.id}/card-photo/retouch`, { consent: true })).json.error, /no photo/);
  assert.equal((await call(look, 'POST', `people/${ann.id}/card-photo/retouch`, { consent: true })).status, 403);
  const r1 = (await call(oper, 'POST', `people/${ann.id}/card-photo/retouch`, { consent: true })).json;
  assert.deepEqual(sent[0], { url: 'https://api.openai.com/v1/images/edits', auth: 'Bearer sk-test-123', model: 'gpt-image-1', prompt: RETOUCH_PROMPT, image: jpeg(1) }); assert.match(RETOUCH_PROMPT, /true likeness/); assert.match(RETOUCH_PROMPT, /do not change the face shape, features, expression, apparent age/);
  assert.equal(r1.pending, jpeg(9, 5000)); assert.equal(r1.original, jpeg(1)); assert.equal(r1.approved, null); assert.equal(r1.state.consentBy, 'oper'); assert.ok(r1.state.consentAt && r1.state.pendingAt);
  assert.equal((await call(oper, 'POST', 'idcards/cards', { ids: [ann.id] })).json[0].photo, jpeg(1), 'not on the card until someone approves it');

  // discard it, try again, approve: now the card carries the retouched photo, and nothing else does
  assert.equal((await call(oper, 'POST', `people/${ann.id}/card-photo/decide`, { use: false })).json.pending, null); assert.equal((await call(oper, 'POST', `people/${ann.id}/card-photo/decide`, { use: true })).status, 409);
  await call(oper, 'POST', `people/${ann.id}/card-photo/retouch`, { consent: true }); const used = (await call(oper, 'POST', `people/${ann.id}/card-photo/decide`, { use: true })).json;
  assert.equal(used.approved, jpeg(9, 5000)); assert.equal(used.pending, null); assert.equal(used.state.approvedBy, 'oper');
  const card = (await call(oper, 'POST', 'idcards/cards', { ids: [ann.id] })).json[0]; assert.equal(card.photo, jpeg(9, 5000)); assert.equal(card.retouched, true);
  assert.equal(svc.getPhoto(T, ann.id), jpeg(1), 'the photo on the record is untouched'); assert.equal(store.credentialsOf(T, ann.id).length, 0, 'and nothing was made for the terminals');
  assert.ok(!store.getSetting(T, 'cardphoto.' + ann.id)!.includes(jpeg(9, 5000).slice(0, 40)), 'sealed in the database');
  svc.savePerson(T, { ...store.getPerson(T, ann.id)!, lastName: 'Renamed', cardPhoto: undefined } as any); assert.ok(store.getPerson(T, ann.id)!.cardPhoto?.approvedAt, 'saving the person keeps it');

  // what the service can answer badly
  answer = () => new Response(JSON.stringify({ error: { message: 'Your request was rejected by the safety system.' } }), { status: 400 });
  assert.match((await call(oper, 'POST', `people/${ann.id}/card-photo/retouch`, { consent: true })).json.error, /refused the photo \(400\): Your request was rejected/);
  answer = () => new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('this is text, not a picture').toString('base64') }] }), { status: 200 });
  assert.match((await call(oper, 'POST', `people/${ann.id}/card-photo/retouch`, { consent: true })).json.error, /not a picture/);
  ic.fetch = (async () => { throw new Error('getaddrinfo ENOTFOUND'); }) as any; assert.match((await call(oper, 'POST', `people/${ann.id}/card-photo/retouch`, { consent: true })).json.error, /could not be reached/);
  ic.allowed = async () => 'a private address'; assert.match((await call(oper, 'POST', `people/${ann.id}/card-photo/retouch`, { consent: true })).json.error, /cannot be used: a private address/);
  assert.equal((await call(oper, 'POST', 'idcards/cards', { ids: [ann.id] })).json[0].retouched, true, 'a failed attempt leaves the approved one in place');

  // a new photo on the record retires the retouched copy of the old one; going back to the real photo; erasure removes everything
  svc.setPhoto(T, ann.id, jpeg(2)); let c = (await call(oper, 'POST', 'idcards/cards', { ids: [ann.id] })).json[0]; assert.deepEqual([c.photo, c.retouched], [jpeg(2), false]); assert.equal(store.getSetting(T, 'cardphoto.' + ann.id), undefined);
  assert.ok(store.getPerson(T, ann.id)!.cardPhoto?.consentAt, 'their agreement stays on record');
  ic.allowed = async () => undefined; ic.fetch = (async () => new Response(JSON.stringify({ data: [{ b64_json: jpeg(7, 5000) }] }), { status: 200 })) as any;
  await call(oper, 'POST', `people/${ann.id}/card-photo/retouch`, { consent: true }); await call(oper, 'POST', `people/${ann.id}/card-photo/decide`, { use: true });
  assert.equal((await call(oper, 'DELETE', `people/${ann.id}/card-photo`)).status, 200); c = (await call(oper, 'POST', 'idcards/cards', { ids: [ann.id] })).json[0]; assert.deepEqual([c.photo, c.retouched], [jpeg(2), false]); assert.equal(store.getPerson(T, ann.id)!.cardPhoto, undefined);
  await call(oper, 'POST', `people/${ann.id}/card-photo/retouch`, { consent: true }); await call(oper, 'POST', `people/${ann.id}/card-photo/decide`, { use: true }); await call(oper, 'POST', `people/${ann.id}/card-photo/retouch`, { consent: true });
  new PrivacyService(svc).erase(T, ann.id, { confirmName: 'Ann Renamed', reason: 'request by the person' }, 'boss');
  assert.deepEqual(['photo.', 'cardphoto.', 'cardphoto.pending.'].map(k => store.getSetting(T, k + ann.id)), [undefined, undefined, undefined]);
});
