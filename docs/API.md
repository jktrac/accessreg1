# Access Register API

The API is the same one the screens use. Anything a screen shows or changes can be read or changed by another
system with an API key. This page covers the calls other systems use most; every call answers JSON.

## Keys

Make a key under **Settings → API keys**. The key is shown once. Send it with every call:

    Authorization: Bearer ark_…

A key has a rank:

| Rank | May |
|---|---|
| Read only | every `GET` below |
| Read and change | also add and change people, credentials and visits |
| Admin | also what an admin may change (access groups, schedules, terminals, certificate kinds) |

A key can be limited to regions (it then sees only the people of those departments and branches), can have an
end date, and can be revoked at any time. No key can manage users, keys, webhooks or settings, change a password
or erase a person: those stay with people who sign in. A key may make 600 calls a minute; past that the answer is
`429`. Everything a key changes is in the audit trail under `key:<its name>`.

## Answers and errors

`200` or `201` with JSON on success. On failure the status says what kind, and the body says why in plain words:

    { "error": "card ending 4471 is already assigned to Thandi Nkosi" }

`400` the request is wrong · `401` no key, or the key is wrong, expired or revoked · `403` the key's rank or the
account's licence does not allow it · `404` no such record (also: a record outside the key's regions) ·
`409` it clashes with what is on file · `429` too many calls.

Times are ISO 8601 in UTC (`2026-12-13T07:42:10.000Z`). Dates on their own are `YYYY-MM-DD`, in the site's own time zone.

## People

| Call | Does |
|---|---|
| `GET /api/people` | Everyone on file. Each has `id`, `firstName`, `lastName`, `kind` (`employee`, `contractor`, `visitor`), `status`, `employeeNo`, `department`, `branch`, `company`, `accessGroupIds`, `items` (certificates and permits with their standing). |
| `POST /api/people` | Add a person. Needs `firstName`, `lastName`; `kind` is `employee` unless given. |
| `PATCH /api/people/{id}` | Change the fields sent; the others stay. `status` is `active`, `suspended` or `blacklist`. |
| `DELETE /api/people/{id}` | Delete (or, where the account keeps records of deleted people, archive). |
| `POST /api/people/{id}/credentials` | Give a credential: `{ "type": "card", "value": "12345678" }`. Types: `card`, `pin`, `face` (a base64 JPEG). |
| `GET /api/people/{id}/photo` | The photo on the person's record: `{ "photo": base64 JPEG or null, "photoAt": … }`. |
| `POST /api/people/{id}/photo` | Save the photo on file: `{ "photo": base64 JPEG }`, 1 KB to 700 KB. `DELETE` removes it. This is not the face the terminals match; give a `face` credential for that. |
| `POST /api/people/{id}/enrol-code` | Give the person a self-enrol code for their phone (where self-enrolment is switched on). Answers `{ "code", "expiresAt", "name" }`; the code is shown this once. `DELETE` withdraws it. |
| `DELETE /api/people/{id}/credentials/{credentialId}` | Withdraw a credential. |

Certificates, medicals, inductions and permits are the person's `permits`:

    PATCH /api/people/{id}
    { "permits": [ { "type": "Medical fitness", "expiresAt": "2027-06-30", "ref": "MF-2291", "issuedAt": "2026-06-30" } ] }

The list sent replaces the list on file. `GET /api/compliance` gives the kinds, their notice periods and everything due or expired.

A change to a person is sent to the terminals by itself; `GET /api/sync/status` shows what is still waiting.

## Events (transactions at the terminals)

    GET /api/events?from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z&type=access_granted&paged=1&limit=500&offset=0

Filters, all optional: `from`, `to`, `deviceId`, `areaId`, `direction` (`in`, `out`), `type` (`access_granted`,
`access_denied`, `door_forced`, `door_held_open`, `tamper`, `duress`, …), `method`, `reason`, `person` (part of a
name or number), `kind`, `department`, `company`. `limit` is at most 500. With `paged=1` the answer is
`{ "rows": […], "total": n }`; page with `offset`. For a live feed use webhooks instead of asking over and over.

## Reports

`GET /api/reports/options` lists the reports and what each can be filtered by. `GET /api/reports/{key}?from=…&to=…`
runs one; the filters are `from`, `to`, `days`, `userId`, `deviceId`, `areaId`, `groupId`, `type`, `personKind`,
`department`, `branch`, `company`, `itemStatus` and `itemType`, each used by the reports it applies to. Add
`format=csv`, `xlsx` or `pdf` for a file. Time and attendance day by day:
`GET /api/tna/report/{late|early|absent|present}?from=YYYY-MM-DD&to=YYYY-MM-DD`.

## Visitors

| Call | Does |
|---|---|
| `GET /api/visits?status=invited` | Visits (`invited`, `checked_in`, `checked_out`, `cancelled`, `denied`). |
| `POST /api/visits` | Book a visit: `firstName`, `lastName`, `hostPersonId`, `purpose`, `expectedFrom`, `expectedTo`; optional `company`, `email`, `phone`, `kind`. |
| `POST /api/visits/{id}/checkin` · `/checkout` · `/cancel` | Move the visit on. |

## Other lists

`GET /api/devices` terminals and whether they answer · `GET /api/groups` access groups · `GET /api/schedules`
schedules · `GET /api/holidays` public holidays · `GET /api/org` departments, branches, their managers and
supervisors, and regions · `GET /api/alarms` open alarms · `GET /api/dashboard` the numbers on the dashboard ·
`GET /api/rollcall` the emergency roll call, when one is running.

## Webhooks

Set up under **Settings → Webhooks**: an https address, and the events it wants. Each message is a `POST` with a JSON body:

    {
      "id": "0b6f…",                       the same on every retry of this message
      "event": "access.granted",
      "time": "2026-12-13T07:42:10.113Z",
      "account": "acme",
      "data": { "time": "…", "terminal": { "id": "gate1", "name": "Main gate" }, "area": "Yard", "direction": "in",
                "person": { "id": "…", "name": "Thandi Nkosi", "employeeNo": "E0412", "department": "Stores" } }
    }

Events: `access.granted`, `access.denied`, `alarm.raised`, `terminal.offline`, `terminal.online`, `person.created`,
`person.updated`, `person.deleted`, `visit.invited`, `visit.checked_in`, `visit.checked_out`, `certificate.due`,
`certificate.expired`, `rollcall.started`, `rollcall.closed`.

Answer with any `2xx` within 8 seconds. Anything else is tried again after 30 seconds, 2 minutes, 10 minutes,
1 hour and 6 hours, then given up. Messages to one address are sent in order, so one that fails holds back those
behind it. After 40 failed tries in a row the endpoint is switched off and says why on the Settings screen.
A message can arrive more than once: use `id` to ignore repeats.

### Checking the signature

Every message carries

    X-AccessRegister-Signature: t=1765611730,v1=5f2c…

`v1` is the HMAC-SHA256, in hex, of the text `<t>.<body>` (the number, a full stop, the exact body received)
keyed with the endpoint's secret (`whsec_…`, shown once when the endpoint is made). Refuse a message whose
signature does not match, or whose `t` is more than five minutes old.

    // Node.js
    const [t, v1] = header.split(',').map(x => x.split('=')[1]);
    const want = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
    const good = crypto.timingSafeEqual(Buffer.from(want), Buffer.from(v1)) && Math.abs(Date.now() / 1000 - t) < 300;

Webhook messages contain names and employee numbers. The system that receives them becomes responsible for that
personal information too.
