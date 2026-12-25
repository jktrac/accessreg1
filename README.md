# TracRegisterOne

**Names (v0.108.0).** The product is **TracRegisterOne** (short: TR1). It was called Access Register until v0.107.0.
Its parts keep names of their own: **Access Register** is the access control part (locations, schedules, access groups
and profiles, anti-passback), **Time Register** is time and attendance, **Shift Register** is the roster, and the last
two together are **WFM**. In the menu, Access Register opens its dashboard and the screen **Access rules**.

What did not change, so that existing installations and keys keep working: the server settings (`ACCESSCTL_…`), the
package name, the database, and licence keys (`ARL1.…`). What did change for anything connected from outside: webhook
headers are now `x-tracregisterone-event`, `-delivery` and `-signature`; the AI connection names itself
`tracregisterone`; and the WhatsApp message templates now begin "TracRegisterOne:" and the test template is
`tracregisterone_test`, so templates approved by Meta under the old wording must be submitted again.
Vendor-neutral access control core. Run tests: `npm test` (Node 22.18+, no dependencies).
- src/types.ts        domain model (tenant-scoped), normalised events, driver capabilities
- src/drivers/        DeviceDriver contract, registry, host (local now; remote site-agent later), simulator
- src/sync/engine.ts  per-device outbox, capability-aware push, backoff retries
- src/store.ts        the store: SQLite by default, PostgreSQL when ACCESSCTL_DATABASE_URL is set (src/pg.ts, src/pg-wire.ts)
Planned drivers: VIRDI/UBio, uFace (Union Community), Hikvision (ISAPI).

## Run
    # demo: simulated devices; prints a one-off admin password on start-up
    ACCESSCTL_DEMO=1 PORT=8080 node --no-warnings src/main.ts
    # real: first admin is created once from ACCESSCTL_BOOTSTRAP="tenant:username:password"
    ACCESSCTL_SECRET_KEY="$(openssl rand -hex 24)" ACCESSCTL_BOOTSTRAP="acme:jk:A-Strong-Passphrase-1" ACCESSCTL_DB=./data.db node --no-warnings src/main.ts
Open http://localhost:8080 and sign in with tenant, username, password (and 2FA code once enabled).

## Accounts and security (built)
Roles viewer / operator / admin; scrypt password hashing; password policy (12+ chars, 3 character classes);
lockout after 5 failures for 15 min; login rate limit; hashed session tokens (8 h); optional TOTP 2FA;
tenant isolation on every query; credential values never returned or audited; audit trail of admin actions.
`ACCESSCTL_TOKENS="token:tenant"` still works as full-admin API keys for integrations. Treat them like root passwords.

## Access rules (built)
Schedules (weekly windows, past-midnight windows, holidays), access groups, areas. A device with an area only holds people whose
groups cover that area (removed from the device otherwise); a device with no area holds everyone. Schedules and groups are pushed to
devices that support them; devices that cannot enforce schedules raise a visible warning. Times are the device's local time, so the
device clock and time zone must be right (device time-zone management is not built yet).

## SaaS site agent (built)
Terminals sit on customer LANs, so the cloud core cannot reach them. A small agent (`src/agent-main.ts`) runs at the site and makes only
OUTBOUND HTTPS calls: long-poll for commands, post results and events. No inbound firewall changes at the customer.
    ACCESSCTL_CLOUD_URL=https://acs.example.com ACCESSCTL_AGENT_KEY=agk_... node --no-warnings src/agent-main.ts
Create the agent (and its one-time key) on the Sites screen. One agent per site; a device with `siteId` goes through that site's agent.
Security: key stored hashed, tenant derived from the key, events accepted only for that site's devices, agent runs only an allow-list of
driver methods, agent refuses to send its key over plain HTTP. Events are buffered at the agent while the cloud is unreachable.
Limits: command queue is in memory (single cloud instance; use a shared queue for multi-instance), no mutual TLS yet, no log gap-fill after outages yet.

## Visitors and contractors (built)
Invite -> check in -> check out, with QR pass (signed, expiring, no personal data inside), optional temporary card, host notifications
(recorded; email/SMS delivery not connected), blacklist, contractor permit expiry (check-in denied if a permit has lapsed), overstay flag,
and POPIA retention purge. Visitors have NO access until check-in and lose all access on check-out, cancellation, denial or expiry.
ID numbers are never stored: only a keyed hash (blacklist matching) and the last 4 characters. Requires ACCESSCTL_SECRET_KEY (16+ chars).
Not covered here: ID/passport OCR, selfie capture and face matching (Visitor Verify), kiosk UI, escort enforcement, induction/NDA capture.
Housekeeping jobs (expire visits, sweep person expiries) run every minute inside the server.

## Reports (built)
Access history (filter by person, device, area, group, event type, dates), who is on site, headcount by area, emergency muster list,
upcoming expiry, inactive users, device success rates. Screen + CSV download (exports are audited; spreadsheet formulas in names are neutralised).
On-site logic uses the reader direction (set each terminal as entry or exit). 'Both' readers cannot tell in from out and are ignored.
Someone "in" for more than 16 h is flagged stale: excluded from headcount but kept on the muster list. Look-back for on-site is 3 days.
Events store the area/direction they had when they happened. Not built: custom report builder, Power BI feed.

## uFace driver (Uni-Ubi)

Add a device with type "Uni-Ubi uFace", its IP address and the terminal password (port 8090 is assumed). At a SaaS site, give the device the site name so the site agent talks to it.

- People are created on the terminal with their name, one card number, and up to three face photos (a `face` credential whose value is a base64 JPEG, under about 700 KB). An unchanged photo is not sent again.
- Suspended, expired, deleted or no-longer-eligible people are removed from the terminal, because it has no "blocked" flag.
- Access records (face and card) are fetched from the terminal's own log every 5 seconds, so events appear a few seconds late, and anything recorded while the server or network was down is collected afterwards (first look-back: 7 days).
- Remote door open is supported.
- Not supported on this terminal: weekly schedules and access groups (the Sync screen warns when a group with a schedule covers a uFace device), fingerprints, PINs, more than one card per person.

**Checked on one real terminal (Dec 2026):** connecting, door open, creating and looking up people, and the format of the record log (face and card records). **Not yet checked on a real terminal:** photos, updating and deleting people, and what the "nobody attached" records (model 5) mean; those are currently ignored.

The terminal's own clock can be in any time zone (the test unit was on UTC+8 in South Africa). Event times are still correct, because the terminal reports absolute times, and the driver works out the terminal's zone from its records. Set the terminal's time zone correctly anyway, or the time shown on its screen and its own time-window rules will be wrong.

If a terminal's log cannot be read, the Sync screen lists it under "Terminals whose event log could not be read".

The terminal password is sent over plain HTTP on the site LAN (that is how the terminal works) and is stored in the database unencrypted for now.

## Stored secrets are encrypted

When `ACCESSCTL_SECRET_KEY` is set (always, outside demo mode), these are encrypted before they are written to the database: card numbers, PINs, face photos and other templates, terminal passwords, two-factor secrets, and the numbers of unknown cards. Names, events and settings are not encrypted.

- **Never change or lose the key.** Without it those values cannot be read, and the app refuses to start with a different key rather than run with unreadable data. Back the key up separately from the database.
- A database written before this feature is encrypted in place the next time the app starts.
- Demo mode without a key stores everything plainly, as before.

## Editing and deleting terminals

Devices > Edit (admins) changes a terminal's name, address, port, password, area, site and direction. A new address or password takes effect at once. "Delete terminal" removes it from the system and keeps its past events; by default it first removes this system's people from the terminal so the door stops opening for them, and refuses if the terminal cannot be reached (untick the box to delete anyway).

## Development checks

`npm test` runs the tests; `npm run typecheck` checks the TypeScript (needs `npm install` once, for the two development-only packages; the app itself still has no dependencies). Both run automatically on GitHub for every push, on Node 22 and 24 (`.github/workflows/test.yml`).

## Dashboard for Access (v0.103.0)

The **Access** button now opens on a dashboard of its own, with the Access screen beside it. It is read-only, has a **Refresh** button, shows only the people, areas and terminals the user may see, and is there wherever access control is licensed (`GET /api/areas/dashboard`).

*Who may go where*

- **Who has access**: active people in at least one access group and those in none, with the suspended and blocked counts.
- **Access ending in the next 30 days**: how many, and the first three by date.
- **Access groups**: the number of groups, schedules and profiles; groups that open no area, have nobody in them, or have no schedule (open at any time).
- **Largest access groups** and **People on each access profile**.
- **Profile changes in the next 7 days**: who moves to which profile on which date, from the access profile roster.

*Areas and terminals*

- **Inside now**: people counted inside, and the three busiest areas.
- **Areas with an occupancy limit**: how full each is; and **Area rules**: areas with anti-passback or a limit, and any whose rule cannot work for want of an entry or exit reader.
- **Terminals**: online and offline, with the offline ones named.
- **Breaches of the area rules, last 7 days**: anti-passback and area-full events by day, and who broke anti-passback most.
- **Public holidays coming up**: the next four that count for access control.

## Dashboards for Visitors and Events (v0.99.0)

Like WFM, the **Visitors** and **Events** buttons now open on a dashboard of their own. Each panel has an **Open** button to the screen behind it and a red edge when it needs attention. They are read when the screen opens (**Refresh** reads again), change nothing, and show only what the user may see: a user limited to a region gets their own hosts' visits, their own terminals and their own people.

*Visitors* (`GET /api/visits/dashboard`; not shown to a host, who sees only My visitors)

- **On site now**: people signed in, split into visitors and contractors, and how many have overstayed.
- **Today at reception**: still expected, arrived, signed out; who is more than 15 minutes late; anyone refused at check-in.
- **Expected next**: the next six arrivals with their host, and whether they registered beforehand when pre-registration is in use.
- **Arrivals, last 7 days** and **Booked, next 7 days**: a column a day.
- **Signed in longest**, **Busiest hosts** and **Companies visiting** (or reasons for visiting, when no companies were given).
- **Registered before arriving**: shown when pre-registration is switched on.
- **Meetings** (when licensed): rooms free and in use now, each room's state, and the meetings coming up. Subjects follow the same switch as the Meetings screen, so they read "Reserved" unless the client chose otherwise.

*Events* (`GET /api/events/dashboard`)

- **Transactions, last 24 hours**: in, out and refused, and by how many people; **Hour by hour**; **Last 7 days**.
- **Refused**: the count, unknown cards or faces, anti-passback; **why**; and the terminals and people refused most.
- **Busiest terminals** and **How people identified** (face, card, fingerprint and so on, where the terminal reports it).
- **Open alarms** and **Latest alarms**, when E-map and alarms are licensed.
- **Audit trail, last 24 hours**: for administrators only, as the Audit screen is.

## Dashboard

The first screen after sign-in. It refreshes every few seconds and shows:

- how many people are on site now, split into employees, contractors and visitors;
- who is on site, filtered by area and type, and a head count per area;
- an in/out board of the latest entries and exits, and recent refusals with the reason;
- terminal health (with each problem in plain words), changes waiting for terminals, visitors still expected today, and refusals in the last 24 hours.

"On site" comes from entry and exit readers, so each reader needs its direction set (Devices > Edit). Anyone in for more than 16 hours is marked "check" and left out of the counts, because they have probably left without clocking out.

## People details, numbering and required fields

Each person can now carry the full masterfile: title, known-as name, ID number, passport number, nationality, gender, date of birth, address, branch, department, cost centre, position, occupation, skills, notes, pay rate and meal code. "Add with full details" and "Edit" on the People screen show them all; the CSV import recognises them too.

- ID number, passport number, date of birth and address are encrypted in the database. Viewers see only the last four characters or a mask; operators and admins see them in full.
- **User numbers**: every new person gets the next number in the range for their type (by default employees from 0001, contractors from 7001, visitors from 9001). Numbers are unique and never reused, and one can be typed in instead.
- **Employee numbers** are unique, and can be assigned automatically with a prefix.
- The **Settings** screen (admins) sets the number ranges, automatic employee numbers, which fields are required for employees, default values for new employees, and a default end date per type.
- Required fields are insisted on when a person is added or their details are edited, on screen and in imports. Changing only status, groups or the T&A link is still allowed for older records that lack them.
- Reports has "People details (masterfile)" for admins, with CSV export. It contains ID numbers, and every export is written to the audit log.

## Importing people from a spreadsheet

People > "Import from CSV" (admins). Save the spreadsheet as CSV with a heading row; comma, semicolon or tab separated all work. Headings recognised (several spellings each): Employee no, First name, Last name (or Full name), Email, Phone, Company, Card, Groups (several separated by `;`), Status, Expires (YYYY-MM-DD or DD/MM/YYYY). Other columns are ignored and listed.

- Choosing a file only checks it: the screen shows how many people would be added, updated or left alone, and each problem with its line number. Nothing is saved until "Import" is pressed.
- People are matched by employee number. Existing people are changed only when "Also update people who already exist" is ticked, and then an empty cell leaves that value as it is.
- Rows with a problem are skipped and the rest are imported. A card that belongs to someone else is never taken from them. Importing the same file twice changes nothing.
- Up to 5,000 people and about 900 KB per file.

## Security headers and sign-in hardening

Every response carries headers that stop the pages being framed by another site or loading anything from elsewhere, and the admin page's script only runs with a one-time value issued with that page (a Content Security Policy with a nonce). A two-factor code can be used once only. Expired sessions are deleted every minute.

## Version, status and passwords on screen

- The running version (from `package.json`) is shown next to the title after sign-in.
- The Devices list has a **Status** column that says in plain words what is wrong with a terminal: why it is offline, a clock in the wrong zone, an event log that cannot be read, changes the terminal has not accepted. Firmware and Clock have their own columns.
- Every password box has an eye button that shows what was typed. Stored passwords (terminal passwords, account passwords) are never sent back to the screen.

## Terminal clocks

The Devices list shows each terminal's own clock zone where the driver can tell (uFace: learnt from its records), in red with "(wrong zone)" when it is not the zone expected. Devices > Edit > "Set terminal clock" sets the terminal's time zone and its clock; the zone is remembered and the clock is corrected again every 12 hours. Event times in this system do not depend on the terminal's zone. **Not yet run on a real terminal**: it relies on the vendor's `device/setTimeZone` and `setTime` calls.

## Adding a card by swiping it

Nobody has to type a card number. There are two ways:

- **Listen at a terminal.** People > Edit > choose a terminal > "Scan card at terminal", then present the card within 60 seconds. The screen shows the last four digits and a "Use this card" button. A card that already belongs to someone is named and not offered.
- **From the Events log.** A swipe refused as "unknown card" has an "Assign card" button; choose the person.

Either way the card replaces any card the person had, and a card that belongs to someone else is refused. The number of an unknown card is kept on the server only, shown as its last four digits, forgotten as soon as it is assigned, and forgotten after 7 days otherwise. Works on any terminal type that reports the number of an unknown card (uFace does, as seen on a real unit).

## PINs

People > Edit > "Give a PIN" creates a random 6-digit PIN, shows it once so it can be handed over, and sends it to terminals that take PINs. "New PIN" replaces it; "Remove PIN" clears it from the terminals too. PINs are unique (a terminal finds the person by PIN alone), stored encrypted, and never shown again or written to the audit log.

On uFace this is **not yet run on a real terminal**. The terminal only accepts a PIN when its identification mode has passwords switched on; if it refuses, the person is still sent with their card and face, and the Sync screen says the PIN was left out.

## Enrolling a face at the terminal

People > Edit > choose a terminal > "Enrol face at terminal". The terminal goes into its own photo-registration mode and the person looks at it. The app waits up to 60 seconds for the new photo to appear on the terminal.

- The person must already be on that terminal (Sync screen showing nothing pending).
- The photo stays on that one terminal. Other terminals do not get it; use "Add photo" or "Use camera" for a photo that goes everywhere.
- A photo later added in the app replaces the terminal's photo.
- Only for terminal types that support it (uFace). **Not yet run on a real terminal**: it relies on the vendor's `face/takeImg` call, whose exact behaviour is assumed.

## Checking who is on a terminal

On the Devices screen, "Check users" reads a terminal and shows two lists. Nothing changes until an admin chooses an action.

- **Not known to this system**: people on the terminal that are not on the People screen (left by other software, an earlier install, or enrolled at the terminal). They can still open the door. Per person an admin chooses:
  - **Import to People**: creates the person here with the terminal's name and card. Photos enrolled at the terminal are kept until a photo is added in this app. Refused if the card already belongs to someone here.
  - **Remove from terminal**: deletes them, and their photos, from that terminal.
  - **Leave alone**: keeps them and marks them as reviewed ("Review again" undoes this).
- **Should be on the terminal but are not**: for example after a factory reset. "Send them again" queues them.

Every action is written to the audit log. People who are on the People screen are never removed by this check. Full card numbers are not shown, only the last four digits.

## Editing people

"Edit" on the People screen changes name, employee number, status, email, phone, company, end date, access groups and card. A card number can belong to only one person; a clash is refused with the holder's name and nothing else is saved. The API accepts only these fields and checks each one.

## Time & attendance

Turn on "Time & attendance" for a person and give them a shift (Time & Attendance screen). Clock-ins come from the same device events as access control, so one terminal serves both.

- A reader with no direction is a time & attendance clock. (Direction "both" is treated the same.) Its punches alternate in, out, in, out.
- If a person uses a clock on a day, the clock punches decide that day's hours and their entry/exit readers are ignored for hours. On a day with no clock punch, entry and exit readers are used instead, so sites with only a turnstile still get timesheets. A reader marked "Do not count for time & attendance" is never used.
- Shifts: start/end (overnight supported, the early-morning punch belongs to the day the shift began), unpaid break, grace for late/early, working days.
- Per day: worked, normal, overtime, Sunday, public-holiday, late and early minutes. Statuses: present, absent, rest, worked on a rest day, incomplete (missing punch), in progress.
- Payroll export refuses (HTTP 409) while any day in the range has a missing clock-in/out. Fix those with a correction (admin, reason required, audited; original punches are kept).
- Reports: daily timesheet, period summary, late, early, absent, present, overtime, first-in/last-out, missing punches, hours. All export to CSV.
- Double taps: a second tap by the same person at the same reader within 60 seconds (configurable) is ignored.
- A reader can be marked "Do not count for time & attendance" (Devices > Edit), for internal doors.
- Optional rule: do not pay time between clocking out and back in during the day (the larger of that time and the break is deducted). The timesheet shows the minutes away either way.
- Optional rule: credit normal shift hours for a rostered public holiday that is not worked.
- Pay rules (overtime/Sunday/holiday multipliers, minimum and rounding of overtime, public holidays, site clock offset) are configurable. The defaults are typical South African practice and are NOT confirmed: check them against your policies and the BCEA before using payroll output.
- Not built here: weekly overtime caps (a pay group can now have period overtime, see "Rules from the legacy Time Register" below), leave and sick days, daylight-saving time zones (fixed UTC offset), multiple shifts per person per week (rosters), approval workflow.

## Anti-passback and occupancy limits

Access screen > "Areas: anti-passback and occupancy limit" (admins change, others view). One row per area.

**What these rules can and cannot do.** Terminals decide at the door and report afterwards (the uFace terminal is read every 5 seconds). The server therefore cannot refuse a second entry at the door. It detects the breach, typically within 20 seconds, records it and tells people. Blocking at the door needs a terminal with its own anti-passback, or one that asks the server before opening; neither is built.

- **Anti-passback.** A breach is an entry by someone who is already inside the area, or an exit by someone already outside. It is stored as an event of its own ("antipassback") against the reader used, with the previous swipe in the reason. It appears on the Events screen, in Access history (Event filter), on the dashboard tile, and can send an email (alert trigger "Anti-passback").
- **Forget position after N hours** (default 12, 1 to 168). Someone who forgot to swipe out last night is not reported this morning.
- Refused swipes, readers with no direction (T&A clocks) and other areas do not count. A person's very first swipe after the rule is switched on is never a breach.
- **Occupancy limit.** People inside = entered and not yet left in the last 16 hours (the same count as "Who is on site"). One event ("area full") when the area reaches the limit and one when it goes over; nothing more until it has dropped below the limit and filled again. The dashboard shows "12 of 50" and marks a full area. Alert trigger: "An area reaches or goes over its occupancy limit".
- Both rules need an entry reader and an exit reader in the area; the screen says so when one is missing.
- A record that reaches the server late (a terminal that was offline) does not raise false breaches for swipes made after it, and backlog older than 15 minutes sends no email.
- Terminal clocks matter: breaches are judged in time order, so keep terminal clocks set (Devices > clock).
- **People left out.** On the person form: "Leave this person out of anti-passback". Their swipes are never reported. The people details report has a column for it.
- **Readers left out.** Devices > Edit: "Leave this reader out of anti-passback". Swipes there are not checked and do not change where a person is. Use it for a reader inside an area that should not count as the way in or out.
- **Anti-Passback Status.** The person form shows, for each area with the rule on, where the rule believes the person is (Inside, Outside or Unknown), since when, and at which reader. Someone with the status right can change it when a person is in the wrong state, for example after following a colleague out without swiping. "Unknown" accepts their next swipe either way. Each change is kept as an event and on the audit trail, and survives a restart.
- **Reports** (Reports screen, with CSV, PDF and scheduled email like the others):
  - *Anti-passback violations*: time, name, employee number, department, area, reader, double entry or double exit, and the previous swipe. Filters: period, person, reader, area, type, department, company, branch.
  - *Anti-passback violations by person*: how many, split into double entries and double exits, and the latest.
  - *Anti-passback status*: everyone the rule currently places inside or outside an area.
- **Who may do what.** Leaving people out of the rule and changing the status are two special rights on user types (Users screen). Full admins have both; nobody else does until a user type gives it to them.
- **Bulk status.** People screen > "Anti-passback: set status in bulk" (shown to those with the status right). Choose the area, who (everyone, or only those shown as inside, outside or unknown), optionally a department and a person type, and the status to set. It first says how many people it will change and asks for confirmation. Only active people are changed; anyone already in that state is left alone. One audit entry records the change.
- Not built: blocking at the door, anti-passback across several areas (nested zones), timed anti-passback (same reader twice within N minutes), a scheduled automatic reset, automatic suspension after a breach, the "left out" tick in the CSV import.

## User types and rights

Admins > "User types and their rights". Besides the three built-in types (viewer, operator, admin), an admin can create types such as "Reception", "HR" or "Supervisor".

- **Rights per screen.** For each screen, tick what the type may do: **View, Add, Edit, Delete**. A screen with no tick is hidden. Add, Edit and Delete need View.

  | Screen | Rights on offer |
  |---|---|
  | People | View, Add, Edit, Delete |
  | Visitors | View, Add (book a visit), Edit (check in, check out, cancel) |
  | Devices | View, Edit (open a door, check users) |
  | Sync | View, Edit (Sync now) |
  | Dashboard, Events, Access, Reports, Time & Attendance | View |

  Giving a person a card, PIN or photo, suspending them and changing their groups are Edit on People.
- **Special rights**, ticked per type:
  - *Leave people out of anti-passback (and put them back).* Without it the tick on the person form is greyed out and the server refuses the change.
  - *Change a person's Anti-Passback Status, one at a time or in bulk.*

  Full admins have both. The built-in operator and viewer have neither: create a user type to give them out.
- **Admin-only, never part of a user type:** admins and user types, settings, sites, audit, email alerts, scheduled reports, the people details report, adding or deleting terminals, access groups and schedules, shifts and time & attendance rules.
- Enforced by the server on every request, not only by hiding menus and buttons. A refused action says why, for example "Your role (Reception) can view People but not change it."
- A time & attendance report on the Reports screen needs both Reports and Time & Attendance.
- Changing a type, or giving an account another type, takes effect on that account's next click.
- A type still given to an account cannot be deleted. Nobody can change their own type.
- Hidden screens do not hide names: every signed-in account can read the short lists other screens need (names of people, terminals, access groups, shifts). ID numbers, dates of birth and addresses are masked for a type without People, and for a type that has nothing but View rights.
- Buttons follow the rights: without Add there is no add row or invite form, without Edit no Suspend, photo, Check in, Open door or Sync now, without Delete no Delete. With View only, a person's details open read-only. Admin-only forms (add a terminal, visitor group) show for admins only. A few less-used buttons inside forms may still show and give the message above when pressed.
- User types saved by earlier versions (hidden / view only / full) carry over: "full" became every right that screen has.

### The standard user types
Every account has these fixed user types, beside the ones a client makes for itself. The screen is called **Users**.

| User type | What it may do |
|---|---|
| Tenant (account owner) | Everything in the account. One per account: the first account created (or the one the supplier created the client with). Other admins cannot remove or change it. The owner can hand the account to another system admin ("Make account owner") and stays on as a system admin. |
| System admin | Everything in the account, except removing or changing the account owner. |
| System operator | People, terminals, access, visitors, reports. No settings, no user accounts. |
| Receptionist | Books visitors, checks them in and out, looks people up, sees the dashboard. Nothing else. |
| System user | Sees every screen, runs and downloads reports (PDF, Excel, CSV). Changes nothing. Not the people details report, and no scheduled emails. |
| System support | Terminals (settings and clock included), sync, events, access groups to look at. No people records, visitors or reports. Cannot remove a terminal. |
| Host | A sign-in for a person who may host visitors (People > "May host visitors"). Sees and books only their own visitors, always with themselves as host; can cancel one that has not started. Cannot check anyone in or out, and sees nothing else. If the person loses the host right or is suspended, the account opens nothing. One host account per person. |

A client's own user types (below) work beside these and cannot take their names.

### Platform user types (the supplier's own account)
With licensing on, accounts in the platform tenant can be platform staff. Only a platform owner creates, changes or removes these accounts.

| User type | What it may do |
|---|---|
| Platform owner | Everything: clients, licences, the level table, platform user accounts. The supplier's admins from before these types existed are platform owners. |
| Platform administrator | Creates clients, sets and renews licences. Not the level table. Manages ordinary accounts on the supplier's side, not platform ones. |
| Platform technician | Sees everything on the platform side, settings included: the client list and licences, the level table, user accounts, the audit trail, and the supplier account's own screens. Changes nothing (their own password and 2FA excepted). |

- "Clients & licences" has a **Client status** table for support: each client's account owner, number of user accounts, whether a mail server is set up, whether the AI connection is on, and when a terminal last reported. Nothing personal from a client is shown.
- Platform staff cannot open a client's account or see a client's people. That would be a separate, audited support-access feature; it is not built.
- A technician is stored as a view-only account, so anything that goes by the stored rank (approving an AI sign-in, for one) refuses them too.
- Not built: resetting another user's password, more than one owner per client account, platform staff acting inside a client's account.

### Limiting a role to sites or areas

In the role form, tick sites and/or areas under "Limit to sites or areas". Tick nothing and the role covers everything. Sites are the site-agent names on terminals; areas are the areas set on terminals (Devices > Edit).

A limited role sees:

- **Terminals** at its sites or in its areas. Any other terminal is "not found" for it, including opening its door, checking its users or listening for a card.
- **Events, dashboard and reports about what happened** (access history, who is on site, headcount, muster, device success): only what happened at its terminals. Someone from another branch who swipes at one of its doors does appear there, by name.
- **People** whose access groups cover one of its areas. Reports about people on file (expiry, inactive users) and all time & attendance reports and timesheets are cut down to those people. Their hours still count punches made at any terminal.
- **Access groups** that cover one of its areas. It can give or take away only groups that lie wholly inside its areas; wider groups show as "also other areas: admin only". A person's groups for other areas are kept untouched when a limited role edits them.
- **New people** must be given at least one of its groups. It can delete a person only if all their groups are its own.
- **Visitors** whose host is one of its people. The blacklist is shared by all branches (last four digits only).
- The role name and its sites/areas show in the page header. Exports (CSV, PDF) are limited the same way.

Rules worth knowing:

- Sites and areas add up: "site durban" plus "area reception" means the terminals at either.
- A terminal with no area takes everybody, so a role that includes one (through its site) sees all people. Give terminals an area for branch separation to work.
- People belong to a role through access groups, not through the branch or department fields. Someone with no access group is visible to admins and unlimited roles only.
- Admins and the built-in roles are never limited. Scheduled report emails are set up by admins and are not limited.
- Importing users found on a terminal (Check users) creates them without groups, so a limited role will not see them until an admin gives them a group.

## Report filters, PDF and scheduled emails

The Reports screen lists the access reports and the time & attendance reports together.

- **Filters.** Each report shows the filters that apply to it: period or number of days, person type, department, company, branch, terminal, area, event and person. Department, company and branch lists come from the people on file and only appear once someone has one. Matching ignores capitals.
- **Download PDF.** A4 landscape, headings repeated on every page, page numbers, the period and filters printed under the title. Times are in site time (the time & attendance clock offset, UTC+02:00 unless changed). A PDF holds at most 5,000 rows and says so when it is cut; the CSV has everything. The people details PDF leaves out ID numbers and other wide columns.
- **PDF text** is limited to Western European characters. Names in other scripts (for example Chinese or Arabic) print as "?". The CSV keeps them.
- **Email this report on a schedule** (admins). Set the report and filters in the bar, then choose: period covered (today, yesterday, last 7 days, last week, this month, last month, last 30 days), daily / weekly / monthly, the time of day (site time), PDF, CSV or both, and up to 20 recipients. "Do not send when there is nothing to report" suits exception reports such as late arrivals. "Send now" sends one straight away.
- Up to 20 schedules. Each run and its result ("Queued", "Nothing to report", "Not sent: no mail server") shows in the list; the email itself shows in the Email log under Settings.
- A run missed by more than a day because the server was off is skipped, not sent late. Monthly schedules use day 1 to 28.
- The people details (masterfile) report cannot be scheduled, because it holds ID numbers and email is not encrypted.
- Attachments over about 7 MB are not sent: the smaller of the two files goes alone, or the run reports that the report is too large.
- Emailed CSV files use site time and open directly in Excel. The "Download CSV" button still gives times in UTC (ISO format), as before.
- **Excel**: every report also downloads as an Excel workbook ("Download Excel"), and a scheduled report can be sent as Excel. One sheet: title, period and filters at the top, a bold header row that stays in view and has filter arrows, all columns, times in site time. Counts and hours are numbers that can be summed; card, ID and employee numbers stay text so leading zeros survive. Written by the program itself (src/xlsx.ts), no library. Not part of a licence module: it is always on, like CSV.
- Excel output was checked by opening it with openpyxl and LibreOffice. Not yet opened in Microsoft Excel itself or Numbers.
- Not built: daylight-saving time zones for schedules (fixed offset).

## Email alerts

Events can send emails. Settings (admins) has three parts.

**Email server.** Mail server name, security (STARTTLS, TLS or none), port, username, password, from address. "Save and send test" sends a test message and shows the mail server's answer if it fails. The password is encrypted in the database and is never sent back to the screen.

**Email alerts.** Each alert has a trigger, optional filters, recipients and a quiet period:

| Trigger | Filters |
|---|---|
| A known person is refused | terminal, area, person |
| An unknown card or face is refused | terminal, area |
| A person is granted access | terminal, area, person |
| Door forced, held open, tamper or duress | terminal, area |
| A terminal goes offline / comes back online | terminal |
| A visitor checks in / has not checked out in time | can also go to the visitor's host |

- Quiet period: after an email, the same kind of event from the same terminal and person is held back for that many minutes; the next email says how many were held back. 0 sends every one.
- At most 100 emails per hour per tenant. A failed email is retried after 1, 5, 15 and 60 minutes, then given up. The Email log shows each email and the error.
- Subject and message can be reworded with {person} {device} {area} {time} {reason} {event}.
- Events older than 15 minutes (for example a terminal's backlog after being offline) do not send emails.
- A terminal is "offline" after two missed status checks in a row (about two minutes).
- The mail server may not be this computer or a link-local address. Set `ACCESSCTL_SMTP_ALLOW_LOOPBACK=1` to allow a relay on the same machine, and `ACCESSCTL_SMTP_PUBLIC_ONLY=1` (recommended for SaaS) to refuse private network addresses.
- Tested against a stand-in mail server only (plain, STARTTLS, TLS, login). Not yet tested against a real provider such as Microsoft 365 or Gmail. Login is AUTH PLAIN with a password or app password; OAuth sign-in is not built.
- Not built: SMS/WhatsApp, alerts for door alarms on uFace (the driver does not read alarm events yet).

## AI connection (MCP)

A client can connect their own AI assistant, which can then answer questions such as "who is on site at the Durban branch?" or "who was late this week?" from live data.

**Two switches ("double knock")**

1. **The supplier** allows it for that client: the "Allow this client to connect an AI assistant" tick on the licence, on a level that includes the AI module. With licensing off there is no supplier, and this switch counts as on.
2. **The client's admin** switches it on under Settings > "AI connection" (with a notice that data will go to the assistant's provider), then creates a key.

Either side can switch off at any time and every key stops at once. A suspended or expired licence stops it too.

**Keys**

- Each key has a name, the assistant it is for, and the **user type it acts as**: Viewer, or one of the client's own user types. The assistant sees exactly what that user type may view, within its sites and areas, and within the client's licence.
- A key is shown once, when it is created. Only a hash is stored. Up to 10 keys; each can be revoked on its own. The list shows when each was last used and how often.
- Every question an assistant asks is written to the client's audit trail with the key's name.
- At most 120 requests a minute per key.

**What an assistant can do (read-only)**

| Tool | Answers |
|---|---|
| who_is_on_site | People inside now, by area |
| find_people | People by name, number, department or company |
| list_terminals | Terminals with area, direction and online state |
| recent_events | Latest events: granted, refused, breaches |
| list_reports, run_report | Every report on the Reports screen except people details: access history, expiry, inactive users, anti-passback, time & attendance |

An assistant cannot change anything: no adding or suspending people, no opening doors. It never receives ID numbers, addresses, phone numbers, email addresses, card numbers or photos.

**Connecting**

- Address: `https://<your server>/mcp`. Header: `Authorization: Bearer <key>` (an `x-api-key` header also works).
- Claude: the simplest route is signing in, with no key (next section). With a key: add it as a custom connector with that header, or in Claude Code: `claude mcp add --transport http access-register https://<your server>/mcp --header "Authorization: Bearer <key>"`.
- Other assistants: anything that speaks MCP over HTTP and can send a header. The key form has a provider list so more can be added; the connection itself is the open standard.
- The server must be reachable by the assistant over HTTPS. Put it behind a reverse proxy with a certificate; the app itself serves plain HTTP.

**Standard and testing**

- Speaks the current MCP revision (2026-07-28: stateless, `server/discover`, the required `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers) and also the older `initialize` handshake (2025-03-26 to 2025-11-25), on the same address.
- Tested with the official MCP client libraries (`@modelcontextprotocol/sdk` 1.32 and `@modelcontextprotocol/client` 2.5), which both connected with the handshake, listed the tools and called them. The stateless revision is implemented from the specification and covered by this project's own tests; it has not yet been exercised by another vendor's client. Not yet tested from Claude itself.
- Not built: actions that change data, per-key choice of individual tools, a usage report per key.

## AI connection: signing in instead of a key (OAuth)

Hosted assistants such as Claude do not take a pasted key. They send the person to a sign-in page on this server. This is built in beside the keys, and the double knock applies to it in the same way.

**What the client's administrator does**

1. In Claude: add a custom connector with the address `https://<your server>/mcp`, then choose Connect.
2. Claude opens the TracRegisterOne sign-in page. Sign in as an administrator of the account (2FA code if used).
3. The next page says which app is asking and where you will be sent afterwards. Pick the user type the assistant acts as, then Allow.
4. The assistant is listed under Settings > "AI connection" > "Assistants that signed in", with who allowed it, when it was last used and a Disconnect button.

**Rules**

- Only an administrator can allow a connection, and only while both switches are on. A wrong password counts toward the same lockout as the normal sign-in.
- The assistant acts as the chosen user type, read-only, exactly like a key: same tools, same sites and areas, same 120 requests a minute, every question on the audit trail (as "AI sign-in: <name>"). Connecting and disconnecting are on the audit trail too.
- The assistant holds a token for one hour and renews it by itself. A connection not used for 60 days ends. Up to 20 connections per account.
- Switching the AI connection off stops every connection at once; switching it on again resumes them without a new sign-in.
- A connection ends for good when: an administrator disconnects it, the assistant disconnects, the administrator who allowed it is removed or is no longer an administrator, or a token that was already replaced or a sign-in code that was already used turns up again (a sign that a copy was taken).

**Setting it up on the server**

- Set `ACCESSCTL_PUBLIC_URL=https://<your server>` (on the Mac: a `PUBLIC_URL=` line in settings.txt). This is the address assistants are told to use. Without it the address is taken from each request, which is right only if the proxy in front passes `X-Forwarded-Proto: https`.
- The server must be reachable from the internet over HTTPS, as for keys. Claude's servers call from Anthropic's published address range.
- `ACCESSCTL_OAUTH=off` removes sign-in and leaves keys only. `ACCESSCTL_OAUTH_CIMD=off` makes assistants register themselves instead of being looked up by address (see below): try this first if a connection from Claude fails at the first step.

**How it works (for whoever maintains it)**

- TracRegisterOne is both the protected resource (`/mcp`) and the authorization server (`/oauth/authorize`, `/oauth/token`, `/oauth/register`, `/oauth/revoke`). A request to `/mcp` without a valid token gets `401` with `WWW-Authenticate: Bearer resource_metadata="…"`; discovery is at `/.well-known/oauth-protected-resource/mcp` (RFC 9728) and `/.well-known/oauth-authorization-server` (RFC 8414).
- Follows the MCP authorization rules (2025-06-18, 2025-11-25 and 2026-07-28): authorization code with PKCE S256 only, public clients only, tokens bound to this server's `/mcp` address (RFC 8707) and checked on every call, the `iss` value on the way back (RFC 9207), refresh tokens replaced at every use.
- Who is asking is established in one of two ways. **Client ID Metadata Document**: the assistant's id is an https address where it publishes its name and return addresses; this server fetches it. **Dynamic registration** (RFC 7591, now deprecated in the MCP rules but still what many assistants use): the assistant registers a name and return addresses. Claude uses the first when the server offers it and otherwise the second.
- Fetching a document from an address a stranger supplies is guarded: https only, public addresses only (never this server, the local network or cloud metadata addresses), the checked address is the one connected to, no redirects followed, 64 KB and 5 seconds at most, results remembered so it cannot be made to fetch in a loop.
- Return addresses must be https, or on the computer itself (`localhost`, any port, for apps such as Claude Code), or an installed app's own scheme. They are matched exactly. The consent page always shows where the person will be sent.
- Tokens are random and stored only as hashes. The sign-in and consent pages contain no script, cannot be framed, and may only post to this server and on to the one checked return address.

**Tested, and not**

- The official MCP client library (`@modelcontextprotocol/sdk` 1.32) ran the whole flow against a running server: discovery from the 401, registration, the sign-in and consent pages driven in a real Chrome browser, the code exchange, tool calls, and renewing a stale token by itself.
- Not yet tested from Claude itself: that needs this server on a public HTTPS address. The Client ID Metadata Document path is tested with stand-in documents and a local https server, not against Claude's real document.
- Not built: sign-in for the admin screens through an identity provider (Microsoft, Google), connections that can change data, organisation-wide sign-in without the consent page (Enterprise Managed Auth), signed (JWT) tokens.

## IN/OUT Board

A board of who is in and who is out, for a reception desk or anyone who needs to find a colleague. It is in the Standard and Enterprise levels and in both Time Register levels. It shows employees and contractors; visitors are not on it. Open it from **In/Out** in the menu; it works on a laptop and on a phone.

**Presence.** A person is IN on site after a granted swipe at an "in" terminal, and OUT after one at an "out" terminal. Each area has its own IN and OUT, so someone can be IN on site and OUT of the workshop, and each board says which location it shows. Nothing is assumed: nobody is sent home at midnight, a refused swipe changes nothing, a repeat swipe while IN keeps the first time, and an old event that arrives late does not undo a newer one. With nothing on record a person is shown as Unknown.

**My views.** Each user keeps their own named views, which no other user sees. A view is all staff, one or more departments, people added by name, or a mix, with people left out one by one. Joiners and transfers follow the people records. A view never shows anyone the user may not see. Each view keeps its own layout (department columns, a directory table or a compact list, separately for laptop and phone), name format, order, columns, status filter and pinned people. One view can open at sign-in. A view changed on two devices is not overwritten silently: the older copy is offered "reload" or "save as new".

**Search.** Part of a first name or surname in either order, with or without accents, or part of an extension or phone number. A view can also show each person's **photo** (with initials for someone without one) and their **email address**, under the name or as a table column; both are options on the view, off unless switched on. Each person can have an **Extension** on their record (Organisation section; the CSV import takes an `extension` column), shown in the name panel and as a table column. The totals (All, In, Out, Unknown) count the people who match; the status tab only narrows the rows. People outside the view are listed separately and never added to it. Press `/` to jump to the search box.

**Notify me when.** Select a name, choose the site or an area, and "next entry" or "every entry". The server matches the events, so it works with the board closed. An alert is raised only by a new arrival after the alert was made: not by where the person already is, a refused swipe, a repeat swipe, a resend of the same event, or an event reported more than five minutes late (that is counted as missed). A next-entry alert ends at the end of the site's day unless another date is given; an every-entry alert needs an end date, at most 30 days ahead, and can be kept to hours and weekdays. Notifications are listed under **My alerts**, with the option of an email that says only that there is a notification. Alerts are the user's own and are kept when a view is deleted.

**Confirmed passage and "access granted".** Most terminals only report that access was granted, not that the person went through. Under **Settings, IN/OUT Board** an administrator ticks the terminals that do confirm passage. Entry alerts are offered only there. Elsewhere the activity list says "Access granted", and an alert can only be an "access granted" alert, and only if the administrator allows those.

**Settings, IN/OUT Board** (administrators only): the site name and time zone, which terminals are the edge of the site (none ticked: all of them), which confirm passage, who may ask for site alerts and for area alerts, the longest alert, and the delay limit.

Everything that is the user's own stays on the board itself: My views (new, edit, duplicate, default), the layout of each view, and My alerts.

Not built yet from the specification: more than one site per client, manual corrections of a status, push notifications, manual drag order and column widths, a separate auditor view, clearing a shared workstation at handover beyond the normal sign-out, and re-checking a user's rights at the moment an alert is sent (rights are checked when the alert is made and when it is read).

**Layouts, sorting and your own positions (v0.88.0).** A view has four layouts: department columns, compact department columns, a directory table and a compact list. The compact department columns keep the department cards but give each person one tight line (name, time of the last change, IN or OUT), so about three times as many people fit on a screen. A view is sorted by up to three levels, chosen in **Edit**: in first or out first, surname, first name, department, job title, branch, extension, or the latest change; the surname settles what is still equal. Or choose **My own positions** and use **Arrange** on the board: drag a person, use the arrows, or type the position number. Pinned people stay at the top, and someone who joins the view later goes to the end. The positions belong to the view, so each user has their own.

## Licensing: levels, limits and terms

For a supplier running the system for several clients (SaaS). Switched on by naming the supplier's own tenant: `ACCESSCTL_PLATFORM=<tenant>` (or a line `PLATFORM_TENANT=<tenant>` in `settings.txt` for the Mac start file). Full admins of that tenant are **super admins** and get a "Clients & licences" screen. Without the setting, licensing is off and everything is allowed.

**Per client the super admin sets:**

- **Level:** Basic, Standard, Enterprise, Time Register Business, Time Register Business Plus or Global Flexible.
- **Active people allowed** and **terminals allowed** (empty: no limit). People counted are active employees and contractors. Visitors and suspended people are not counted.
- **Billed:** monthly or annual, and a **valid-to** date (empty: no end date). "Renew" moves the date on by one month or one year.
- **Allow AI connection** (the supplier's half of the two-switch control), **suspended**, and a private note.

"New client" creates the client's name, its first admin account and its licence in one step.

**What each level contains** is a table on the same screen that super admins can change. People, terminals, enrolment, events, the dashboard and on-screen and CSV reports are in every level. Access control (access groups, schedules, access profiles, the access chart) is in Basic, Standard and Enterprise and cannot be unticked there. The starting table:

| Module | Basic | Standard | Enterprise |
|---|---|---|---|
| Time & attendance | yes | yes | yes |
| PDF reports | yes | yes | yes |
| Import people from a CSV file | | yes | yes |
| Open a door from the screen | | yes | yes |
| Anti-passback | | yes | yes |
| Email alerts | | yes | yes |
| Reports emailed on a schedule | | yes | yes |
| Company name and logo | | yes | yes |
| Visitors and contractors | | | yes |
| WhatsApp notices to hosts | | | yes |
| Social media and messaging contacts per person | | | yes |
| Occupancy limits per area | | | yes |
| Anti-passback reports | | yes | yes |
| E-map and alarm panel | | | yes |
| Automatic suspension, planned suspension (leave) and their notices | | | yes |
| Deleted people stay on record, with biometric data kept for a set time | | | yes |
| Block list, with an alarm and a notice | | | yes |
| Telegram notices to hosts | | | yes |
| User types with rights, site/area limits | | | yes |
| Site agents | | | yes |
| AI connection | | | yes |

Upgrading the software never takes a module away from a client. A level table or a Global Flexible licence saved before a module existed keeps what it had: import, door open and messaging contacts (which were in every level) stay, and occupancy limits and anti-passback reports stay wherever anti-passback was. From the next time the table or licence is saved, it means exactly what is ticked. So after upgrading an installation whose level table was changed by hand, open **Clients & licences** and set the table to the list above.

### Time Register Business and Time Register Business Plus

Two levels for a client who wants time and attendance and no access control.

- **Time Register Business:** terminal management, people and enrolment (face, fingerprint, card, PIN), events, the dashboard, Time Register (shifts, breaks, pay rules, timesheets, approval, payroll export), public holidays, PDF reports, CSV import, email alerts, reports emailed on a schedule, your company name and logo, ID card printing and the IN/OUT Board.
- **Time Register Business Plus:** the same, plus Shift Register (rostering) and the employee self-service page that comes with it.

Neither has access control. In the product that means:

- There are no access groups, schedules or access profiles. They cannot be made (the server refuses, by name), the Access screen becomes **Holidays**, and the person form has no access fields.
- **Every active person is on every terminal, at all hours**, so anyone can clock at any terminal. A terminal's area and its "enforce schedules" setting are ignored. Suspended, expired and block-listed people are still refused, and deleted people are on no terminal.
- "Access from the roster" in Shift Register is not offered.
- The supplier cannot tick Access control into these two levels. A Global Flexible licence with Access control unticked behaves the same way.

Moving a client to or from one of these levels re-evaluates every person on every terminal straight away. Moving to an access level means people need access groups again before a terminal in an area will hold them, so set the groups first.


Where only one of anti-passback and occupancy limits is in the licence, the other rule of an area is left as it was. A person's messaging contacts already on file are kept when the module is not in the licence; they are only hidden and not changed.

**Global Flexible** has no fixed content: its modules are ticked client by client.

**How it is enforced**

- A module outside the licence is refused by the server by name ("Time & attendance is not part of your licence (Basic)"), its menu and buttons are hidden, and its background work stops (alerts, scheduled reports, anti-passback checks).
- At the people or terminal limit, adding one more is refused with the numbers. Editing existing people is never blocked. If the supplier lowers a limit below what is in use, nothing stops working; the client is told and cannot add more.
- 14 days before the end date the client's admins see a notice. After the end date there are 7 days of grace. After that, and when suspended, the client can view everything and change nothing.
- **Doors are never affected by the licence.** Terminals decide access themselves, and events keep being collected.
- A client existing from before licensing was switched on has "no licence set": it keeps everything, without limits, until the supplier sets one. The supplier's own tenant is never limited.
- The client sees its level, usage and end date under Settings > "Your licence". Licence changes are on both audit trails.

**Limits of this version**

- It protects a server the supplier runs. On a server the client runs themselves, someone with access to the machine could change the setting or the database. A signed licence key for on-premises installations is not built.
- No prices, invoices or payment: this records what was sold and enforces it. No automatic renewal, no email to the supplier when a licence is about to end, no usage history per month.

## Company name and logo

Settings > "Company name and logo" (admins). Each tenant sets its own.

- The name and logo show at the top of every page, for everyone signed in to that tenant.
- PDF reports print the company name above the title and the logo at the top right of the first page. This includes reports sent by email on a schedule. The footer carries the company name.
- Logo file: PNG or JPEG, up to 300 KB, 16 to 2000 pixels a side. Transparent PNGs keep their transparency. A file that could not be printed (16-bit or interlaced PNG, CMYK JPEG, SVG) is refused when it is uploaded, with the reason.
- Not on the sign-in page (the tenant is not known until someone signs in), not in the text of alert emails, and no choice of colours.

## Single sign-on for users (Microsoft, Google, OpenID Connect)

Users can sign in with their organisation's own sign-in instead of a password kept in TracRegisterOne. An Enterprise module. Set up under **Settings > Single sign-on for users** by the account owner or a system admin; the card lists the steps to take at Microsoft Entra ID, Google Workspace or another OpenID Connect provider (Okta, Keycloak, AD FS and others), and shows the redirect URI to enter there.

- **Who a person is** comes from the email address on their user account (Users screen). Signing in never creates a user: no account with that address, no entry. The user type and rights stay as set in TracRegisterOne.
- **On the sign-in page** the user fills in the account name and presses **Sign in with single sign-on**. Each account also has a direct link, `/sso/start?tenant=<account>`, shown in the settings.
- **Passwords off** (optional): everyone must use single sign-on, except the account owner, who can always sign in with a password so there is a way in when the provider is down or the client secret has expired.
- **2FA**: with single sign-on the 2FA code of TracRegisterOne is not asked. The second step is the provider's job; switch multi-factor sign-in on there.
- **Email domains** (optional): only addresses from the listed domains may sign in. Recommended with Google.

What is checked on every sign-in: the standard authorization-code flow with PKCE, state and nonce; the provider's signature on its answer (RS256 or ES256, against the keys the provider publishes); that the answer comes from the configured issuer, is meant for this application, has not expired and belongs to this very sign-in attempt; and that the provider has not marked the email address as unconfirmed. The first single sign-on ties the user account to that identity at the provider; a different identity that later turns up with the same email address is refused until an admin presses **Reset SSO link** on the Users screen (changing the account's email address also clears the tie). Microsoft's shared issuers (`common`, `organizations`) are refused, because they accept sign-ins from any Microsoft customer: use your own directory's issuer. The client secret is stored encrypted and never shown again. Failed attempts and their reasons are in the audit log (`login.sso_fail`).

Settings: `ACCESSCTL_SSO=off` removes the feature. `ACCESSCTL_SSO_ALLOW_PRIVATE=1` lets the provider be on a private network address (an in-house Keycloak or AD FS); this is the default on an installation with no `ACCESSCTL_PLATFORM`, and off where a supplier hosts many clients, so that a client cannot point the supplier's server at the supplier's own network. Behind a proxy, set `ACCESSCTL_PUBLIC_URL` so the redirect URI is the public address.

Microsoft and Google accept a redirect URI on plain http only for `localhost`. For anything else the system must be reached over https.

## Licence keys for on-premises installations

Where the customer runs TracRegisterOne on their own server, there is no supplier tenant to set the licence from. Instead the supplier issues a **signed licence key**, and the customer pastes it in under **Settings > Licence key**.

How it works: the supplier holds a private key and signs each licence with it (Ed25519). The installation holds only the matching public key. It can check a key, but nobody at the customer can make one or alter one: changing a single character, such as the number of people or the end date, makes the key invalid.

**Once, at the supplier:**

```
node scripts/licence-key.ts keygen
```

This writes `licence-private.pem` (keep it secret and backed up; never put it on a customer's server; it is in `.gitignore`) and `licence-public.pem` (ship it with every installation, beside `package.json`, or put its contents in `ACCESSCTL_LICENCE_PUBLIC_KEY`, or point `ACCESSCTL_LICENCE_PUBLIC_KEY_FILE` at it).

**For each customer:**

```
node scripts/licence-key.ts sign --private licence-private.pem --customer "Acme Mining" --level enterprise \
     --people 500 --terminals 20 --until 2027-12-31 --install 1DC2-79EA-844D
```

Options: `--level basic|standard|enterprise|flexible`, `--features a,b,c` (Global Flexible), `--people`, `--terminals` (leave out for no limit), `--until YYYY-MM-DD` (leave out for no end date), `--term annual|monthly`, `--ai`, `--install <installation ID>` (the key then works on that installation only; the ID is shown on the customer's licence screen and in the start-up log), `--tenant <account>`. `show --public ... --key ...` prints what is in a key.

**On the installation:**

- With a public key in place and no `ACCESSCTL_PLATFORM`, the installation is licensed by key. Without a public key, and without a platform tenant, licensing stays off as before.
- Before a key is entered there is a 14-day trial with every module. After that, everything can be viewed and nothing changed until a key is entered. Doors and terminals keep working throughout.
- A key sets the level, the modules, the limits and the end date. The warning, the 7 days of grace and view-only after expiry work as for any licence. A new key can always be entered, also after expiry.
- What each level contains comes from the product, not from a table on the installation, so it cannot be widened locally.
- Only the account owner or a system admin can enter a key. Every key entered is written to the audit log.

Limits to be honest about: the check runs inside software the customer controls. A customer with the source code and the will can remove the check; a signed key stops casual changes and copied or edited keys, not a determined programmer. A key without `--install` works on any installation. If the private key is lost, new keys cannot be issued without sending every installation a new public key; if it leaks, anyone can issue keys.

## The dashboard, and views that are remembered

**Dashboard.** Everything is on one screen, as panels that each draw a picture: who is on site by type, movement hour by hour over the last 24 hours, head count by area (against the occupancy limit where one is set), attendance today (of the people due to work, who is in on time, late, not in yet, or due later, and who is on leave), open alarms, terminal health, refusals by reason, visitors, the in/out board, and changes waiting for terminals. **Double-click a panel** (or press its Detail button, or Enter when it has the focus) for the full list behind it, with a button to the screen it belongs to. The detail stays open until closed; the dashboard refreshes again afterwards.

**Each user's own order.** *Arrange* lets a user move panels forward or back and hide the ones they do not need. The arrangement belongs to that user and is kept on the server, so it follows them to any computer. Until they arrange it, the order suits their user type: a security guard starts with alarms and terminals, a receptionist with visitors. Panels for screens a user may not open are left out.

**Events.** The filters are: from, to, terminal, area, event, direction, method, person type, department, company, person and reason. Clicking a terminal, area, event, person or reason in the list shows only that, so a question can be narrowed step by step. *Today*, *Last 24 hours* and *Last 7 days* set the period in one click. The filters are remembered for each user.

**Reports.** The last report a user ran comes back with its filters at the next visit.

**Menu.** The top menu holds the working screens. The user icon at the right opens a menu with Account, Settings and Sign out; Users, Devices and Sync sit under Settings there, and a short row under the header moves between those four. A user sees only the entries their user type allows.

**Wide tables.** The screen uses the full width of the window. Where a table is still wider than the window, the buttons at the end of each row stay in view while the rest scrolls sideways. On the People screen a double-click on a row opens that person.

## Demonstration data

A ready-made set of sample data for demonstrations and for trying every screen and report: a made-up logistics company with **3 campuses, 100 simulated terminals, 500 employees, 60 contractors, visitors, and 90 days of transactions that end at the moment the data is built** (about 220 000 of them).

On a Mac: put `scripts/start-demo-mac.command` in a folder of its own and double-click it. It downloads the latest version, builds the data, shows the user names and password, and opens the app on port 8095. It never touches your real database. By hand:

```
npm run demo:data        # builds demo-data.db (about 10 seconds) and prints the user names and the password
npm run demo:start       # starts the app on it
```

What is in it, so that nothing is empty:

- **Places and access**: Corporate > campus > building > floor > area; 9 schedules (office hours, three shifts including one past midnight, five meal-time bands, a split shift, some closed on public holidays and one with its own holiday times); 34 access groups, some picked at campus level; 29 access profiles; a three-week profile roster for 40 rotating shift workers; South African public holidays.
- **People in every state**: active, on leave now, leave in the past and booked ahead, suspended by hand, suspended automatically for no activity, a spare card suspended for no use, on the block list (with attempts and alarms), deleted but kept on record, joined during the period, contractors whose access has ended or ends soon, with permits. Full masterfile details throughout.
- **Transactions of every kind**: through the gate, the time clock, the work area and the canteen; late arrivals, early departures, overtime, absences, forgotten clock-outs, weekend and public holiday work; refusals for an unknown card, outside the schedule, the wrong area, an ended contract, a suspended person; anti-passback breaches both ways.
- **Alarms**: door forced, door held open, tamper, terminal offline, power failure, duress and block-list alarms; most acknowledged and closed by the two guards with an issue from the list, a few still open.
- **Visitors**: 30 hosts; visits completed, on site now, expected, cancelled and not arrived; contractor visits with permits; a visitor blacklist.
- **Time and attendance**: seven shifts, timesheet corrections, and data for every T&A report.
- **Four site maps** with all 100 terminals placed on them.
- **Time Register extras**: shifts with paid tea breaks and an unpaid meal, a night shift allowance from 22:00 to 06:00, and the first half of last month approved and locked.
- **Shift Register**: pay rates per category and a weekly budget, demand per shift, two rotating patterns, availability and leave, this week's roster published (with a change after publishing, open shifts and acknowledgements), next week in draft, and employee self-service switched on with requests waiting.
- **People**: an extension number and an employment category for every employee and contractor.
- **ID cards**: a format of its own for employees, contractors and visitors.
- **Visitors, newer parts**: four staff invitations (in force, planned, with a transaction limit, cancelled); pre-registration switched on with conditions of entry, a warehouse induction with three questions, the address and parking, and a QR code, with half of the expected visitors already registered.
- **Job costing**: six activities with job references, a project code on every terminal and a usual activity for most people.
- **Meetings**: three rooms matched to terminals with five sample bookings (one in progress, one awaiting the room, one private). Microsoft 365 is not connected in the demonstration, so it is switched off and the bookings open no doors.
- **Time shown as hours and minutes** on timesheets and reports.
- **IN/OUT Board**: the site gates as the edge of the site, turnstiles and gates confirming passage, three saved views each for `admin`, `reception.naledi`, `reception.megan` and `oper.lindiwe`, one alert running and one notification raised today.
- **User accounts**: two of every user type (system admin, system operator, receptionist, system user, system support, security guard, host), two each of three custom user types (one limited to the Durban areas), and on the supplier's account two each of platform owner, platform administrator and platform technician. There is one account owner, because an account can have only one.

Things to know: everything in it is invented. Every account has the same password, printed when the data is built (`DEMO_PASSWORD=...` sets your own), so this is for demonstrations on your own computer and not for a server others can reach. The data is the same on every run except that it always ends "now": build it again on the day, so that people are on site. The terminals are simulated and are loaded again at each start, which takes about two minutes in the background; the screens work meanwhile. Entries in the audit trail carry the time the data was built, not the dates of the events. Timesheet reports cover at most 63 days at a time, so the 90 days are read in two parts. People have cards and PINs but no face photos.

### On Windows

`scripts/start-demo-windows.cmd` does the same on Windows 10 or 11: put it in an empty folder and double-click it. It needs

`scripts/start-demo-android.sh` runs the demonstration on an Android phone or tablet, for showing it away from a computer (from 0.116.1). Install Termux from F-Droid, run `pkg update && pkg install nodejs curl unzip`, then `bash ./start-demo-android.sh` in a folder of its own. It prints the address other devices on the same Wi-Fi can open. It is for a demonstration only: Android stops background apps, so keep Termux open. **Not yet run on a real phone**: it was run on Linux only.
Node.js 22 or newer. Windows may show "Windows protected your PC" the first time: choose More info, then Run anyway.
**Not yet run on a Windows computer**: it was written without one to test on.

## Public holidays

Public (bank) holidays are recorded once, under **Access > Public holidays**, and used in two places.

- **Access control.** Each schedule says what it does on a public holiday: *as a normal day* (the default, so recording holidays never locks anyone out by surprise), *no access*, or *these times* (its own holiday time bands, up to 5, which may run past midnight). Terminals that hold schedules are sent the holiday dates; uFace terminals with "Enforce schedules" get each person's times for the day, so a holiday is applied on the day itself.
- **Time and attendance.** Hours worked on a public holiday are holiday hours, paid at the public holiday rate in the pay rules.

Each holiday has a date, a name, an optional **Every year** tick (the same day and month from that date on, for fixed days such as 25 December; not for days that move, such as Good Friday), and two ticks for whether it counts for access control and for time and attendance. **Load public holidays** fills in a year from a ready-made list. South Africa is included: the twelve days of the Public Holidays Act, Good Friday and Family Day worked out from Easter, and the Monday after any holiday that falls on a Sunday. Days declared for one year only (an election day) must be added by hand, so check the list against the official one.

Still there from before: a schedule's own *extra closed dates* (for a company shutdown that is not a public holiday) and the pay rules' *extra holidays for time and attendance only*.

## PostgreSQL

By default the data is in one SQLite file, which suits a single site well. For a hosted service, or where the customer's IT department wants the data in a database server they already run and back up, TracRegisterOne can keep its data in **PostgreSQL** instead. It has been tested on PostgreSQL 16 only; other recent versions should behave the same but have not been tried.

```
ACCESSCTL_DATABASE_URL=postgres://user:password@host:5432/database
```

- Nothing extra is installed: the PostgreSQL client is part of TracRegisterOne. The tables are created at the first start. The database user needs rights to create tables in the database (or in the schema named below).
- **Encryption of the connection**: for any host other than the same machine, the connection must be encrypted or the app does not start (`sslmode=require` is the default). `?sslmode=verify-full&sslrootcert=/path/ca.pem` also checks the server's certificate and name, which is what to use over the internet (for Amazon RDS, download Amazon's certificate bundle and name it there). `?sslmode=disable` switches encryption off, for a private network you trust. The start-up log says whether the connection is encrypted.
- **Sign-in to the database**: SCRAM-SHA-256 (PostgreSQL's default), MD5 or a plain password. A password with characters such as `@ / : #` must be percent-encoded in the address, or leave it out of the address and set `ACCESSCTL_DATABASE_PASSWORD`.
- `?schema=name` keeps all tables in a schema of that name instead of `public`.
- `ACCESSCTL_SECRET_KEY` works exactly as with SQLite: card numbers, PINs, photos, ID numbers and terminal passwords are encrypted by the app before they reach the database.
- **Backups**: the built-in daily backup is for the SQLite file only. With PostgreSQL, back the database up with `pg_dump` or the hosting service's snapshots; the Settings screen says so.
- **One running copy of the app per database.** The app keeps some data in memory and assumes it is the only writer. Do not point two running copies at the same database (or schema).

**Moving an existing installation from SQLite to PostgreSQL.** Stop the app, then:

```
node scripts/sqlite-to-postgres.ts /path/accessctl.db "postgres://user:password@host:5432/database"
```

Everything is copied as it is, in one transaction, and the row counts are compared at the end. The SQLite file is only read. Then start the app with `ACCESSCTL_DATABASE_URL` and the **same** `ACCESSCTL_SECRET_KEY` as before; with another key the app refuses to start. Keep the SQLite file until you have checked the result.

How it is built, and its limits: the app's statements are written once, for SQLite, and rewritten for PostgreSQL as they are used (`src/pg.ts`). The connection runs on its own thread and the app waits for each answer, so there is one connection and one statement at a time; a slow statement holds up everything else for its duration. That is the same behaviour as with SQLite and is fine for the sizes tested, but it has not been load-tested with tens of thousands of people or millions of events. If the database server restarts, the app connects again at the next statement; a change that was in progress at that moment fails and is not saved.

For developers: `ACCESSCTL_TEST_PG=postgres://... npm test` runs the whole test suite against PostgreSQL (every test store gets a schema of its own, named `t_...`; drop them afterwards). CI does this on every push.

## Backups

- **Automatic.** Once a day the app writes a complete copy of the database into a `backups` folder beside the database file, checks that the copy can be read, and keeps the newest 14. The first one is made about half a minute after start. It is a consistent snapshot, taken while the app runs.
- **Status.** Settings > "Database backup" (admins) shows when the last one was made, and turns red if it failed or is more than 36 hours old.
- **By hand:** `node --no-warnings src/backup.ts "<database file>"` takes one now. `node --no-warnings src/backup.ts --check "<backup file>"` tests that a backup is complete.
- **Restore:** stop the app, copy the backup file over the database file (rename it to the database's name), and start the app with the **same secret key**. Without the key the backup cannot be opened.
- **Keep a copy elsewhere.** A backup on the same disk does not survive the disk. Copy the `backups` folder to another machine or to cloud storage. Backups hold personal data and are encrypted only where the database is (ID numbers, card numbers, passwords), so store them as carefully as the database.
- Settings: `ACCESSCTL_BACKUP_DIR` (another folder), `ACCESSCTL_BACKUP_KEEP` (how many to keep, default 14), `ACCESSCTL_BACKUP=off` (when the host makes its own backups).
- Not built: restore from the screen, backup download from the screen, automatic copy to cloud storage, a backup per tenant on a shared SaaS server.

## Starting and updating on a Mac

`scripts/start-mac.command` updates and starts the app in one step.

1. Copy it once into the folder that holds your database (`accessctl.db`).
2. Double-click it. The first time, macOS may refuse because it was downloaded: right-click it, choose Open, then Open.
3. On first run it asks for the secret key (the same one you have been using) and the port, and remembers them in `settings.txt` in that folder, readable only by you.

Each run it downloads the latest version from GitHub into an `app` folder beside it, keeps the previous version as `app.previous`, stops a copy still running on the port, starts the app and opens the browser. With no internet it starts the version already there. Tested on Linux only; not yet run on a Mac.

## Terminals that do not answer

Screens no longer wait for a terminal that is switched off or unreachable. The Dashboard and Devices screens show the last known state at once and check again in the background; a terminal that answers quickly is still shown fresh. The very first look at a terminal waits up to 1.5 seconds and then shows "checking…". Opening another screen shows "Loading…" immediately.

## Filters and pages on Events and Audit
- **Events**: filter by from/to time, terminal, kind of event and person (part of a name, an employee number or a user number). 100 rows a page with "Older" and "Newer"; the count shows how many match. The search runs in the database, so it covers every stored event, not only the latest few hundred. Filters stay set while you visit other screens; the 4-second refresh keeps them.
- A user type limited to sites or areas still sees only events from its own terminals, and the counts are of those.
- **Audit**: filter by from/to time, who, what (one action, or a whole group such as all "person" actions) and any text in the entry. Paged the same way. "Download CSV" gives every matching entry (up to 50,000), and the download is itself recorded as `audit.export`.
- API: `GET /api/events?paged=1&from=&to=&deviceId=&type=&person=&limit=&offset=` and `GET /api/audit?paged=1&from=&to=&actor=&action=&q=&limit=&offset=` answer `{ rows, total }`. Without `paged` both answer the plain list they always did.
- Not built: saving a filter under a name, an Events download (use the "Access history" report, which has the same filters and CSV, Excel and PDF).

## Telegram notices to hosts

Licence module **Telegram notices to hosts** (Enterprise by default). Set up under **Settings > Telegram notices to hosts**; the steps are on that card.

- A Telegram bot cannot write to someone first. Each host gets a **personal link** from their record under People ("Get their link", or "Email them the link"). They open it in Telegram and press Start; from then on the bot can reach them. A link works once and for 14 days; a new link replaces the old one.
- Linked hosts get the visitor notices by Telegram as well as by email: arrived, left, not checked out in time, and optionally each door.
- The host can stop them by sending `/stop` to the bot; an admin can Unlink on the person's record.
- The supplier's bot serves every client unless a client sets up a bot of their own. The token is stored encrypted and never shown again.
- Messages are fetched by asking Telegram for updates every 5 seconds, which needs only an outbound internet connection: it works on a local installation with no public address.
- Telegram is free. Messages are tried three times; the card lists the last 50 since the server started (this list is not kept across a restart).

## Supplier support: looking into a client account

On the supplier's **Clients & licences** screen every platform user (owner, administrator, technician) has **View account** beside each client. It opens that client's account to look, for support:

- View only: nothing can be changed, added, deleted or opened.
- 30 minutes at a time; "Back to my own account" ends it sooner.
- ID numbers, passport numbers, dates of birth and addresses are masked. Report downloads, the people details report, backups and the AI connection's keys are not available.
- Each time is written to the client's own audit log as `supplier:<user>` with action `supplier.view`, and to the supplier's audit log.
- The client can switch it off: **Users > Allow our supplier's support staff to look into this account** (account owner or system admin). While it is off, View account is refused with that reason.

## Locations: Corporate, campus, building, floor, area

On the **Access** screen, the Locations card holds where things are. Corporate is the client itself (one per client) and is the top of the tree. Under it come campuses, buildings and floors, and under those the areas that terminals are in. **Any level can be skipped**: a building can sit straight under Corporate, a floor straight under a campus, an area straight under a building or under Corporate. A place can only go under a place of a higher level.

- Add a campus, building or floor with its name and what it belongs under. Rename and Remove are on each row; removing a place moves what was under it up one level and deletes no terminal or area.
- Each area has a pick-list saying where it is. A terminal's area is still set under Devices.
- **An access group can pick whole campuses, buildings or floors**, as well as single areas. It then opens every area under them, and follows the tree: an area added to the building later is opened without touching the group, and one moved out is closed. The group list shows what was picked and the areas that opens.

## Users and their own access

On the **Users** screen:

- **Users cannot change their own access rights** (a tick, for the account owner or a system admin to set). With it on, a user cannot change their own access groups, access profile, roster or end date. The account owner and system admins still can, and a colleague with the right can do it for them. Everything else on their own record stays editable.
- **Own record**: which person on file a user is. Set it with Link (employee number, user number or email address). Without a link, the system goes by an email address on the account that matches exactly one person on file; a host account is its host.
- Anyone who may edit people can put someone on the block list; only admins can take them off.
- Any user who can see a person may correct their anti-passback status, singly or in bulk.

**Scheduled reports** can be sent to user accounts (ticked on the schedule, delivered to the email address on each account) as well as to typed addresses.

## Access groups, access profiles, the access chart and the profile roster

All on the **Access** screen; in every licence level for now.

**Access groups** are a set of areas with a schedule. They can now be edited, and **cloned**: Clone asks for a new name, makes a copy with the same areas and schedule, and opens the copy for editing. The original is not touched.

**Access profiles** are several access groups combined. A person with a profile has every group in it, on top of any groups given to them by hand ("access groups of their own" on the person's record). Changing a profile changes it at once for everyone who has it. Profiles can be edited and **cloned** the same way. Deleting a profile leaves its people with only the groups of their own. Where two groups in a profile open the same area at different times, the person is allowed during either.

**Access chart.** Pick a group or a profile (or press Chart on its row). For each area it opens, with the terminals in that area, there is one bar per day of the week, midnight to midnight, green where access is allowed. A band that runs past midnight shows its late part on the day it starts and its early part on the next day. For a profile, each area says which groups open it. Hovering over a bar gives the exact times, holidays are listed underneath, and **Print** prints the chart alone.

**Profile roster**, for shift work. From a date, a person changes to another profile (or to none) and stays on it until their next roster entry.

- For a team: tick the people in the roster list (search by name, number, department or current profile), choose the date and the profile, and press Add to roster. Admins only.
- For one person: on their record under People, which also shows their profile now and the changes coming. Anyone who may edit people.
- An entry for today takes effect at once; a later one at midnight on its date (site time), checked every minute. Entries that have done their work are dropped.
- A profile set by hand after a roster entry took effect is left alone until the next entry's date.
- Changes made by the roster are in the audit log with actor "roster".

The same limit applies as for schedules: a terminal enforces times only if its driver sends schedules to it.

## Schedules (access time zones)

A schedule is an access time zone: the times at which people may transact. Access groups are linked to a schedule. On the Access screen an admin adds, edits and deletes schedules.

- Each day of the week has **up to 5 time bands**, each a start time and an end time, so a schedule can hold a different pattern for every day. "Copy to all days" gives the other days the same bands as one day.
- A band whose end time is earlier than its start **runs past midnight**: 22:00 to 06:00 ticked for Friday is open from Friday 22:00 to Saturday 06:00. It belongs to the day it starts on.
- Holidays (dates) close the schedule for the whole day.

A terminal enforces a schedule only if its driver supports it.

**Uni-Ubi uFace terminals** hold no weekly schedules, only a few time windows per person that apply every day. So with **Enforce schedules on this terminal** ticked (Devices > Edit), TracRegisterOne works out each person's allowed times for today from every schedule that gives them that terminal, sends them (`person/createPasstime`), and sends the next day's just after midnight, site time.

- A band that began yesterday and runs past midnight counts for this morning. A holiday in a schedule gives no time that day.
- A person who also has a group with no schedule is not restricted, and any windows are taken off the terminal.
- The terminal holds 3 windows a day per person. Where a day has more, the closest are joined, which gives slightly more access than the schedule, never less; the Sync screen says so.
- If the terminal refuses the windows, the person stays on the terminal unrestricted and the Sync screen says so.
- The tick is off by default, so a terminal in use is not changed by an upgrade. **This part has not been run on a real terminal yet**: the call and its format come from the vendor's sample program, and the limit of 3 is not confirmed.
- If the server is off over midnight, the day's windows are sent when it starts again; until then the terminal applies yesterday's.

On a uFace terminal a blocked person (suspended, on the block list, deleted) is removed from the terminal, because it has no "blocked" flag. Their face is then seen as a stranger, so a notice or alarm for a suspended or block-listed person can only name them when they use a card.

## Deleted people kept on record, and the block list

Two licence modules, both Enterprise by default and tickable per client on Global Flexible.

**Deleted people stay on record** (Settings > When a person is deleted). With "Keep their record" ticked, Delete on the People screen no longer erases the person:

- They are removed from every terminal and cannot transact. Their cards and PIN are withdrawn at once, so a card can be issued to someone else.
- Their details and their history stay: events and reports still show their name.
- Their biometric data (face, fingerprint, iris) is kept for the number of days set (30 by default), then removed for good by the system. 0 removes it with the delete.
- They no longer count towards the licence, cannot host visitors, and are hidden on the People screen until "Show deleted" is ticked.
- **Restore** brings them back as Suspended, with their biometric data if it is still held; cards and PIN have to be issued again. Making them Active is a separate step.
- **Delete for good** on a deleted person erases the record. Where records are kept this is for admins only (`DELETE /api/people/<id>?permanent=1` does it in one step). Past events then remain without a name.

Visitors are always removed outright. Without the tick, or without the module, Delete works as before. Deleting, restoring and the removal of biometric data are in the audit log.

**Block list.** "Block list" on a person (People screen) asks for a reason and sets their status to the block list. They are refused at every terminal. When they use or try to use a terminal:

- an event "block list" is recorded in the Events list, with the reason and whether the terminal refused or granted;
- an alarm "Block-listed person at a terminal" opens on the alarm panel, naming the person, whatever alarm events are ticked (it needs the e-map and alarm panel module);
- the notice "A person on the block list uses, or tries to use, a terminal" is emailed to the users ticked for it under Settings, at most once per person every 10 minutes.

A card is recognised by its number even when the terminal reports only the number. **Unblock** takes the person off the list as Suspended. A person on the visitor blacklist is treated the same way if they have a record. Blocking and unblocking are in the audit log with the reason.

## Automatic suspension, planned suspension (leave) and notices

Licence module **Automatic suspension, planned suspension (leave) and their notices**: Enterprise by default, and tickable per client on Global Flexible. Set up under **Settings > Automatic suspension and notices**; planned suspensions are set on each person under **People**.

**People with no activity.** "Suspend a person after N days without a granted transaction." A suspended person is blocked on every terminal. The count runs from the latest of: the person's last granted transaction, the day the rule first saw them, and the day they were last made active again. So switching the rule on never suspends everyone at once, and someone an admin re-activates gets a fresh N days. Refused attempts do not count as activity. Visitors are left out, and so is anyone ticked "Never suspend this person, or their card, automatically" on their record. To give access again, set the status back to Active.

**Planned suspension (leave).** On a person's record: first day, last day and a reason. From the first day to the last the person is suspended; the day after, they are active again without anyone doing anything. Days are the site's own dates. A period that starts today takes effect at once. Up to 20 periods per person; they may not overlap. Removing a period that is in force gives access back immediately; setting the status to Active by hand while a period runs is refused with that advice. Someone who was already suspended by hand is not touched by a period and is not made active when it ends.

**Unused cards and other methods.** "Suspend a card or other method after N days without use", for the methods ticked (card, PIN, face, fingerprint, QR code). Only that method stops working; the person stays active and their other methods keep working. A suspended card still belongs to its holder (it cannot be given to someone else), and **Reactivate** on the person's record puts it back in use with a fresh count. Each method's last use is noted when it happens. For a person with several cards this needs a terminal that reports which card was used; with one card, any card transaction of theirs counts.

**A suspended person or card at a terminal.** When a suspended person transacts, or a suspended card is presented, an email goes out saying who, where, when, why they are suspended (the leave dates and reason, automatic suspension, or plain Suspended) and whether the terminal granted or refused. At most one email per person every 10 minutes. Records older than 15 minutes being caught up from a terminal's log are not emailed.

**Who receives which automatic notice.** A grid of notices against user accounts:

| Notice | When |
|---|---|
| A suspended person, or a suspended card, is used at a terminal | as it happens |
| People suspended automatically for no activity | when the hourly check suspends anyone, as one list |
| Cards and other methods suspended automatically for no use | the same |
| Planned suspensions (leave) that start or end | when any start or end, as one list |

Notices go to the email address of each ticked user. User accounts have an **Email** field for this on the Users screen; a host account without one uses the address of its person on file. The mail server is the one under Settings (the same as for email alerts). Sent and failed notices appear in the email log.

**Timing.** Planned suspensions are checked every 5 minutes; activity once an hour. **Check now** on the settings card runs both at once.

**Audit.** Every automatic suspension, re-activation after leave, suspended method and re-activated method is in the audit log with actor "system" or the user who did it.

Limits to know: a terminal that removes a blocked person entirely may report a suspended person's face or fingerprint as "unknown", and then there is nobody to name in a notice; cards are recognised by number either way. Scheduled reports keep their own recipient lists, as before.

## E-map and alarm panel

Licence module **E-map and alarm panel** (Enterprise by default). Two screens, **E-map** and **Alarms**.

**E-map.** An administrator adds maps: a site plan first, then a map for each building or floor, each one a PNG or JPEG picture (a large picture is made smaller in the browser before it is sent; the stored picture is at most 700 KB). Maps sit in a tree ("Belongs under"). With **Arrange**, terminals are placed on the picture and dragged to where they stand; each gets an icon from a fixed set (door, turnstile, gate or boom, card reader, face terminal, time clock, exit, lift, parking, camera, building, floor) and an optional label. A link to another map can be placed the same way, so a guard clicks a building on the site plan to open its floor.

- An icon is **green** when all is well, **red** when its terminal has an open alarm or is not answering, and grey while it is still being checked. A red icon pulses until someone has acknowledged the alarm.
- A map link, and the map's entry in the tree, turn red when anything on that map or on a map under it is red, so a problem on a floor shows on the site plan.
- The latest event is shown at its terminal for 20 seconds as it happens (who, and whether granted or refused). Clicking a terminal shows its state, its latest event and a button to the alarm panel.
- The screen refreshes every 4 seconds.

**Alarms.** Chosen events raise an alarm: by default door forced, door held open, tamper, duress, power failure, terminal offline and anti-passback breach; occupancy limit and access refused can be ticked too. While an alarm is open, repeats of the same event at the same terminal are counted on the one line. A guard **acknowledges** an alarm (it then shows who is dealing with it), and when it is dealt with **records and closes** it: an issue chosen from the list plus notes. Closed alarms stay in the history with who closed them and when; every step is in the audit log. A terminal coming back online is noted on its offline alarm, but a person still closes it. The menu shows the number of open alarms.

**Issue list.** Administrators edit the list on the Alarms screen (one issue per line, up to 50). An issue that begins with "Other" makes the notes compulsory.

**Who can do what.** The fixed user type **Security guard** sees the dashboard, events and the e-map, and responds to alarms. System support has the same rights on these two screens; system users see them without responding; administrators also draw maps and change the settings. Custom user types have the areas "E-map" and "Alarm panel", and a type limited to sites or areas sees only the terminals and alarms inside them.

**Report.** "Alarms and how they were dealt with" (CSV, Excel, PDF): raised, alarm, terminal, person, events, status, acknowledged by and when, closed by and when, issue, notes.

In demo mode, `POST /api/sim/<deviceId>/event {"type":"door_forced"}` raises an event so both screens can be tried without hardware.

Not included: sounding a siren or opening a door from the map, camera pictures, and notices by email or WhatsApp when an alarm is raised (the Alerts feature can already send email on the same events).

## WhatsApp notices to hosts
A host can be told on WhatsApp, beside the email, when their visitor checks in, checks out, or has not checked out in time; and, if the account ticks it, at every door. It uses Meta's WhatsApp Business Platform (Cloud API) directly, with no other provider in between.

**Who sends.** One WhatsApp sender on the supplier's account serves every client: the supplier pays Meta and can bill clients from the "WhatsApp this month" count on Clients & licences > Client status. A client can instead set up its own WhatsApp Business account under the same Settings card; its messages then go out through that and are not counted to the supplier. On a single-company installation the company sets up its own.

**Setting up the sender (once, by the supplier)**
1. In Meta Business: add a phone number to the WhatsApp Business account, and create a system user access token that does not expire, with permission to send WhatsApp messages.
2. In WhatsApp Manager, create the five message templates listed on the Settings card (category Utility), worded exactly as shown, and wait for Meta to approve them:

| Template name | Body |
|---|---|
| `visitor_arrived` | TracRegisterOne: your visitor {{1}} has arrived and checked in at {{2}}. Please meet them at reception. |
| `visitor_left` | TracRegisterOne: your visitor {{1}} checked out at {{2}}. No reply is needed. |
| `visitor_overstay` | TracRegisterOne: your visitor {{1}} has not checked out by the end of the booked visit. Please check with reception. |
| `visitor_door` | TracRegisterOne: movement by your visitor {{1}}. They {{2}} at {{3}}. No reply is needed. |
| `tracregisterone_test` | TracRegisterOne: this is a test message for the account {{1}}. WhatsApp notices are working. |

3. Signed in to the supplier's account: Settings > "WhatsApp notices to hosts" > enter the phone number ID and the token, Save sender, then "Send a test message" to your own phone.

**What a client does**
- Settings > "WhatsApp notices to hosts": tick the first box. Door movements are a second tick, off by default because every message is charged.
- On each host's record (People): tick "Has agreed to receive WhatsApp notices". WhatsApp requires the person's consent, and nothing is sent without that tick. The number used is the WhatsApp contact on the record if it is a number, otherwise the mobile number; a number written the local way (082…) gets the sender's country code (27).

**Rules and limits**
- A licensed module ("WhatsApp notices to hosts"), in Enterprise by default. An existing saved level table does not gain it by itself: tick it on Clients & licences.
- The existing "Notices to hosts" switches still decide which events produce a notice at all; WhatsApp is a second channel for the same notices.
- At most 200 messages an hour per account. Messages wait in a queue: a failure to reach Meta is retried after 1, 5, 15 and 60 minutes; a refusal that a retry cannot change (template not approved, wrong number) is given up on at once and Meta's reason is shown.
- The access token is stored encrypted and never shown or logged. Each message, its result and Meta's reason for a refusal are listed on the Settings card, and on Visitors > "Notices to hosts".
- **Not tested against Meta.** The request is built from Meta's published format and tested with a stand-in. The first real test message, once the sender and templates exist, is the proof.
- Not built: delivery and read receipts (needs a public address for Meta to call back), replies from hosts, WhatsApp for alerts or scheduled reports, messages to visitors, Telegram, a per-client price or cap.

## Messaging and social media contacts
- Every person's record (People > Edit, under Contact) has a list of messaging and social media contacts: WhatsApp, Telegram, KakaoTalk, Messenger, Signal, WeChat, LINE, Viber, Microsoft Teams, Instagram, Facebook, LinkedIn, X, TikTok, or "Other" with the app's name typed in. Each is a number, username or link. Up to 10 per person.
- They appear in the people details report as one column ("Messaging and social media"), and in its CSV and Excel downloads.
- Import: a spreadsheet column headed with the app's name (WhatsApp, Telegram, Kakao, Messenger, Signal, WeChat, Line, Viber, Teams, Instagram, Facebook, LinkedIn, Twitter or X, TikTok) is read. On an update, a filled cell replaces that app only.
- They are contact details for people to use. The system does not send messages through these apps: notices still go by email. An AI assistant is never given them.

## Hosts for visitors
- **Who may host**: on People, an employee or contractor gets the tick "May host visitors". A host must have an email address (notices go there); the mobile number is kept beside it for reception. A visitor can never be a host.
- **Host ID**: every host has a 4-digit host ID, unique in the account. Type one or leave it empty to be given one. Reception can pick a host by name or type the ID. It identifies the host; it is not a password, and it is separate from a door PIN.
- **Host access group**: each host can have their own access group for their visitors ("Their visitors get this access group"). A visitor booked for that host receives that group, so they can reach that host's area and nothing else. With none chosen, the account's standard visitor group is used. The group given is recorded on the visit.
- **Every visit has a host**: a visit cannot be booked without one, and only someone with the host right who is active can be chosen. Taking the right away, or suspending the host, stops new bookings; visits already booked stay.
- **Notices to the host** (by email, Visitors screen > "Notices to hosts"):
  - when the visitor checks in at reception, checks out, or has not checked out by the end of the visit;
  - at every door the visitor enters or leaves by while checked in, with the terminal, area and time.
  - Each kind can be switched off per account (admins). At most 50 door notices per visit; events older than 15 minutes (a terminal catching up after being offline) are not sent; the account's limit of 100 emails an hour applies.
  - Every notice is listed with its result, including why one could not be sent (no mail server, no address, limit reached).
  - An alert rule with "also email the host" no longer sends the host a second copy: the rule goes to its other recipients only.
- The people details report has the columns "May host visitors" and "Host ID".
- API: `GET /api/visits/hosts`; `POST /api/visits` takes `hostPersonId` or `hostPin`; `GET/POST /api/settings/host-notices`; people take `canHost`, `hostPin`, `hostGroupId`.
- Tested with a stand-in mail queue and in a browser; not yet with a real terminal or a real mail provider.
- Not built: SMS or WhatsApp to the mobile number, the host approving or refusing a visit, a sign-in for hosts to book their own visitors, host fields in the CSV import, notices for refused doors.


## Meetings (Microsoft Teams and Outlook rooms)

A meeting room in Microsoft 365 is matched to the terminals at its door. When someone books a meeting in Teams or Outlook and adds the room, the people invited are let in for that meeting.

- **Entry** opens a set number of minutes before the meeting starts (15 unless changed) and closes when the meeting ends.
- **The way out** stays open after the end, so nobody is locked in when a meeting runs over. Once a person has swiped out after the end they are taken off the exit too, and they cannot come back in. For someone who never swipes out, the way out closes after a set number of hours (4 unless changed).
- **Who:** the organiser and everyone invited, matched to people on file by email address. Anyone who declined is left out. Outside guests are booked as visitors (below).
- **Outside guests become visitors.** Each invitee from another organisation is booked as a visitor with the organiser as host, for the meeting's time, exactly as if the host had booked them on the Visitors screen: they appear on reception's expected list and the host is told when they check in. The organiser must be a host ("May host visitors" on their record); if not, the meeting list says so and nobody is booked. A guest who has checked in at reception is let in at the room's door like the other delegates. If the meeting moves, the visit moves; if it is cancelled or the guest is taken off, the visit is cancelled, unless the guest has already checked in. An invitee with the organiser's own email domain who is simply not on file is not treated as a visitor. This can be switched off under Settings.
- **Guest settings are the client's own** (Settings, Meetings): book every outside guest, or only those the host or reception confirms are coming in person (someone joining online needs no visit); make a meeting's organiser a host automatically, or leave that to an administrator; and a list of the client's other email domains (a sister company, say) whose people are never visitors. With "confirmed only", the guests waiting for an answer are listed on the Visitors screen, and on a host's own screen for the meetings they organised.
- **Changes:** a moved meeting moves its access; a cancelled one loses it at the next read. The calendars are read every minute.
- **Rooms:** under Settings, Meetings, each room is entered with its name, its email address in Microsoft 365, its entry terminals and its exit terminals. A room with no exit terminal is taken to have free exit. "Find rooms in Microsoft 365" lists the organisation's rooms to pick from, with building, floor and seats where the administrator has filled them in; it needs the extra permission `Place.Read.All`.
- **The room must accept.** A booking counts only once the room has accepted it. A request the room has not answered yet (a room that needs approval) is shown as awaiting the room's answer and opens no door; one the room declined is not a booking.
- **The Meetings screen** (under Visitors in the menu) shows every room, whether it is free now and until when, and its bookings for today and tomorrow. It is read-only: rooms are still booked in Teams or Outlook. By default every booking reads "Reserved"; a switch under Settings shows the subject and who booked it instead. Who is invited is never shown there.
- **Meeting access is on top of normal access.** It puts the delegate on the room's terminals for the meeting whatever their access groups say, at any hour, and takes nothing away from what they already have. A person who is suspended or on the block list is still refused.
- **If Microsoft cannot be reached**, the meetings last read stay in force and the fault is shown under Settings.
- **Private meetings** are shown as "Private meeting": the subject is not kept.

What the client's Microsoft 365 administrator sets up: an app registration with the Microsoft Graph application permission `Calendars.Read` (admin consent given; it can be limited to the room mailboxes with an application access policy) and a client secret. The directory (tenant) ID, application (client) ID and secret are entered under Settings, Meetings; the secret is stored encrypted and never shown again. "Test the connection" signs in and reads the first room's calendar. TracRegisterOne only reads calendars; it writes nothing to Microsoft.

It is in the Enterprise level and needs access control. It has been tested against a stand-in for Microsoft Graph only, not yet against a real Microsoft 365 account or a real terminal.

Not built yet from the meeting rooms proposal: change notifications from Microsoft (the calendars are read every minute instead, which needs no address open to the internet); booking, extending or releasing a room from here; and room door displays (Fanvil).

**Where it sits (v0.99.0).** Meetings is no longer a button of its own in the top menu: it is the third screen under **Visitors**, after the Visitors dashboard and Visitors, because a room booking is what brings most visitors in. Its settings (the Microsoft 365 connection, the rooms and their terminals, the guest rules and the subject switch) have a section of their own, **Settings, Meetings**, in place of a card under Integration. Where Visitors is not licensed, the button in the top menu reads Meetings and opens the room schedule. The licence, the API paths (`/api/meetings…`) and everything the feature does are unchanged.

## Visitor pre-registration

A visitor who has been booked gets a link. Before they arrive, on their own phone or computer and without signing in, they fill in what the site still needs, read and accept the terms and conditions, and read and confirm the induction. It works for every visit, whether booked at reception, by a host, or from a Teams or Outlook meeting.

Everything is the client's choice, under **Visitor pre-registration** on the Visitors screen (administrators):

- **Use pre-registration** at all, and whether the link is **emailed** to the visitor when the visit is booked.
- **Required or not:** when required, reception cannot check a visitor in until it is done; the visit stays open and the screen says why.
- **What is asked:** mobile number, company and vehicle registration, each not asked, optional or required.
- **Terms and conditions:** on or off, with the client's own heading and text. The visitor must tick that they accept.
- **Induction:** on or off, built with the induction tool on the same card. An induction is a heading, optional opening words, any number of **parts** (each a heading and what the visitor must know), an optional link to a video or document, and optional **questions**, each with two to six answers and the right one ticked. "Start from an example" loads a ready-made induction for an office, a warehouse or distribution centre, or a construction site, to adapt. The client sets how many questions must be right (all, unless a number is given) and **how many days an induction stays valid**: a visitor with the same email address is not asked again within that time. An induction that is reworded must be done again. A visitor who gets too few right is told the score and asked to read it again; which answers were wrong is not said.
- **Where to come:** the site's address, parking instructions and an optional map link, shown on the visitor's page and in their email. For a visit made from a Teams or Outlook meeting, the meeting room, building and floor are shown too.
- **QR code for the entrance:** off, or shown on the visitor's page once they have registered. The code holds a nine-digit number, which is given to the terminals as the visitor's card when they are checked in, so a QR scanner at the entrance reads it like a card. Either it works **after reception has checked the visitor in**, or it works **without reception**: a visitor who has pre-registered is then checked in automatically when their visit starts, and their host is told.
- **Vehicle registration** can be not asked, optional or required. Make it required where vehicles are let in by number plate recognition; it is kept on the visit and shown to reception. TracRegisterOne does not yet pass it to a number plate system.

Reception sees "Done" (with the vehicle registration, if given) or "Not yet" against each visit, with a **Copy link** button to send the link by WhatsApp or any other way. When and what the visitor accepted is kept on the visit and in the audit trail.

The link is the only key. It is signed, names one visit, shows the visitor only their own first name, the host, the time and the site's texts, and stops working when the visit is over or cancelled. Emailing the link needs a mail server and the system's public address (`ACCESSCTL_PUBLIC_URL`); without them, reception copies the link.

The QR code has been tried in the browser only: whether a given terminal's scanner hands the number over as a card number has not been tested on a real terminal.

Not asked for in pre-registration: an ID number (that is still taken at booking, where the blacklist is checked) and a photo (that is self-enrolment at reception).

## Inviting a colleague (staff invitations)

A host can invite an employee or contractor into the host's own visitor areas for a set time. Example: Employee A has access to Building A and Employee B to Building B. A has a meeting in Building B, so B, who is a host for Building B, invites A.

- **Where:** on the Visitors screen ("Invite a colleague"), and on a host's own screen when they sign in with a host account.
- **Which areas:** always the host's own visitor areas: the access group for their visitors on their record under People, or the account's standard visitor group when they have none of their own. There is no choice of area, so nobody can invite a colleague to a building or area they do not host.
- **Who can be invited:** any active employee or contractor except the host. Nobody can invite themselves. Visitors are booked as visits, not this way.
- **When:** a date with a start time and an end time (an end time earlier than the start runs past midnight), up to 31 days.
- **Transactions allowed (optional):** the number of granted transactions the guest may make in the invited areas. Every granted swipe at a terminal in those areas counts, in or out, so a visit in and out again is two. Swipes in areas the guest could already enter do not count, and nor do refusals. When the number is reached the access is taken away. Left empty, there is no limit until the end time.
- **What happens:** within a minute of the start time the guest is given the host's group and the terminals are updated; at the end time, when the number is reached, or when the invitation is cancelled, it is taken away again. The guest keeps everything they had before, and a guest who already had that group keeps it afterwards.
- **Who sees what:** a host account sees and cancels only its own invitations. Operators and administrators see all of them and can make one on a host's behalf, still only into that host's areas. Every invitation and cancellation is in the audit trail. The guest is emailed if they have an email address and a mail server is set up.

It is part of the Visitors module and needs access control, so it is not offered on the Time Register levels.

## File names
- Settings > "File names" (admins) sets how the files the system produces are named. Four optional parts, in this order: **heading** (free text, such as the company or site), **report name** (as shown on the Reports screen), **date** or **date and time** (site time, written `2026-12-12` and `2026-12-12 14h30`), and **generated by** (the username, or `system` for a scheduled email). A part left blank or unticked is left out.
- Between the parts: a dash (`Acme - Access history - 2026-12-12 - jk.pdf`), an underscore (`Acme_Access_history_2026-12-12_jk.pdf`) or a space. An example is shown as you change the settings.
- Applies to report downloads (PDF, Excel, CSV), reports sent by email, the audit trail download and time & attendance exports. One setting per account.
- With nothing chosen, files keep their built-in names (`transactions.pdf`; emailed reports: the schedule's name and the date), exactly as before.
- Characters that are not allowed in file names on Windows or macOS are replaced by spaces; names are cut at 150 characters, keeping the extension.
- Not built: changing the order of the parts, a different convention per report, free text between parts, naming of the database backup files and the people import template.

## Product branding
- The product is **TracRegisterOne**: its logo is on the sign-in page, its mark and name in the header of every page, and it is the browser tab icon. Colours come from the logo: deep navy header, bright blue for buttons and the active tab, lighter blue for highlights. Light and dark mode both follow it.
- The client's own name and logo (Settings, "Company name and logo") sit beside the product's in the header, on a white plate so any logo stays readable on the navy bar. They are separate things: a client can never replace the product logo.
- PDF reports print the client's logo when they have set one, and the TracRegisterOne logo when they have not. The footer always names TracRegisterOne. Emails are signed "TracRegisterOne".
- Files: `ui/brand/logo.png` (sign-in page), `mark.png` (header), `favicon.png`, `logo-print.png` (PDFs, on white). To change the artwork, replace those four files.

## Certificates, medicals, inductions and permits

Under **Settings** list the kinds of thing people must hold that run out (Medical fitness, Site induction, First aid,
Forklift licence, a hot work permit), each with its own **notice period** in days and what happens once it has
expired: a warning only, or access refused at the terminals. What each person holds goes on their record, with the
expiry date, a reference number and the date issued.

- From the notice period before the expiry date an item is shown as **due**; after the date as **expired**. Both are
  highlighted on the People screen (with a filter for "due or expired"), on the dashboard panel and in two reports:
  *Certificates and permits* (one line per item) and *Certificates and permits by department*. Both reports filter by
  department, branch, company, kind of item and standing.
- A notice goes out once when an item comes due and once when it runs out: to the users chosen for that notice under
  *Automatic suspension and notices*, and to the manager and supervisors of the person's department or branch.
- Terminals that can show a message when a person transacts are sent a line such as "Medical fitness expires in 12
  days". This is in place for the simulator; a VIRDI driver will use it when it is built. The Uni-Ubi driver does not.
- An item of a kind that is not in the list gets a 30-day notice period and only warns.

## Departments, branches, managers, supervisors and regions

The People screen filters by department and branch and can group the list by either. On **Users**, name the manager
and the supervisors of each department and branch (they are people on file; they do not need a user account).

A **region** is a group of departments and/or branches. A user who is given one or more regions sees and manages only
the people in them: on People, in Events, on the dashboard, in reports and in a roll call. A user with no region sees
everyone, and the account owner always does. A region limit can be combined with a user type limited to sites or areas.

## Emergency roll call

**Roll call** in the menu. Starting one takes a snapshot of everyone whose last swipe was in. Marshals open the same
screen on their phones (the address of the app followed by `#rollcall` opens it straight after sign-in) and mark each
person *Safe* or *Not on site*; a phone number on the person's record becomes a Call button. Everyone works on the
same list, which refreshes every five seconds.

- A swipe out during the roll call marks the person *Not on site*; a swipe at a terminal ticked as an **assembly
  point** marks them *Safe*.
- At an assembly point, being seen is what counts: a swipe the terminal refuses still marks a known person *Safe*.
  A refused swipe anywhere else changes nothing.
- Someone marked *Not on site* who then swipes at an assembly point becomes *Safe*. Once a person is *Safe*, a later
  swipe does not change it.
- Someone who swipes at an assembly point but is not on the list (they came in behind somebody else) is added as
  *Safe*, shown as "(not shown as on site)". They can also be added by hand.
- A swipe stamped up to 30 seconds before the roll call started is accepted, because a terminal's clock may run a
  little behind the server's.
- Starting and closing a roll call needs a user who can make changes; marking people needs only a sign-in.
- Closing files the roll call with who was never accounted for. The last 12 are kept in full.

The list is only as good as the swipes. It does not replace a head count where the law or the site rules ask for one.

## Webhooks

**Settings → Webhooks**: an https address and the events it wants (access granted or refused, alarms, terminals going
offline, changes to people, visits, certificates coming due, roll calls). Each message is signed with the endpoint's
own secret, retried after 30 seconds, 2 minutes, 10 minutes, 1 hour and 6 hours, and sent in order. An endpoint that
fails 40 times in a row is switched off and says why. What is waiting survives a restart. The format and how to check
a signature are in [docs/API.md](docs/API.md).

Addresses on private networks are refused where a supplier hosts many clients (`ACCESSCTL_PLATFORM` set) and allowed
on an installation of your own; `ACCESSCTL_WEBHOOKS_ALLOW_PRIVATE=1` or `=0` sets it either way.

## API keys

**Settings → API keys** makes a key for another system: read only, read and change, or admin; optionally limited to
regions and with an end date. The key is shown once and kept only as a hash. A key cannot manage users, keys, webhooks
or settings and cannot erase a person. Each key may make 600 calls a minute. The reference is
[docs/API.md](docs/API.md), also shown on the Settings screen.

## Privacy requests, a copy of a person's information, and erasure

**Settings → Privacy requests** is a register: who asked, for what (a copy, a correction, deletion, an objection), when
it was received and the date by which to answer (30 days unless you set another number). Requests are closed as
completed or refused; a refusal needs its reason.

On a person's record, under *Privacy*:

- **Download everything held about this person**: one file with the record, credentials (card endings only; biometric
  templates and PINs are named, not reproduced), certificates, visits, attendance adjustments, every swipe and who
  changed the record.
- **Erase this person**: after typing the full name and a reason. The record, credentials, biometric data and
  attendance adjustments are removed and every terminal is told to delete the person. Their swipes stay as door
  history with nobody attached, and the audit trail keeps what was done with the person's details taken out.

What erasure does not reach: backups made earlier (until they are replaced), reports already exported or emailed, and
messages already sent. A person on the block list, or one with a user account tied to their record, is not erased
until that is dealt with. Deciding whether a request must be granted, and what other laws require you to keep, is the
Information Officer's job; this is a tool for carrying the decision out.

## VIRDI terminals (stages 1 and 2)

TracRegisterOne talks to VIRDI / UNION terminals in their own protocol, with no Windows program in between. This was read from two network captures of one UBio-X Face Pro (firmware 61.01-070.00) and is **not yet run against a real terminal**; every message it sends is byte for byte what UNIS sent in those captures.

| Works | Not yet |
|---|---|
| The terminal signs on and shows as online, with model, firmware and hardware (MAC) address | Faces, fingerprints and PINs from TracRegisterOne |
| Its clock is set, in the zone chosen for it, each time it signs on | Schedules and access groups on the terminal |
| Live events: who, when, by card, fingerprint, face or PIN, granted or refused | The snapshot photo the terminal takes at each event (received, not kept) |
| An unknown card is recorded with its number, so it can be given to a person | QR codes, messages on the terminal's screen |
| Door open from the Devices screen | Events the terminal stored while it was offline (untested) |
| People with a card are put on the terminal, updated, and removed when suspended, expired or deleted | More than one card per person; terminals holding more than about 900 users (the user list then comes in a form not yet read) |

How people are handled:

- The terminal knows a person by a number of up to 8 digits. That number is the person's **user number**. Events are matched the same way.
- A person is on the terminal only while they are active and have a card. Their name is sent in plain letters, 15 at most.
- **Card numbers.** The two terminal families write the same card differently: a Uni-Ubi terminal as a decimal number (3207779226), a VIRDI terminal as 8 hexadecimal characters with the bytes the other way round (9AD332BF). Keep the decimal form on a person's record; it is converted for each terminal, and an unknown card swiped at a VIRDI terminal is recorded in the decimal form too. A number typed in the VIRDI form is understood when it has a letter in it, or `0x` in front.
- **A user who was already on the terminal is never overwritten or removed**, whether enrolled at the terminal or by UNIS: the terminal may hold their fingerprints and face, which TracRegisterOne has no copy of. The Sync screen says so for that person. Their events still arrive, under the person with that user number.
- TracRegisterOne keeps a list of the people it put on each terminal, and only ever removes those.

A VIRDI terminal is not called: **it calls its server**. TracRegisterOne listens on port 9870 (`ACCESSCTL_VIRDI_PORT` to change it) from the moment a VIRDI terminal is on file.

1. Under **Devices**, add a terminal of type **VIRDI (UBio-X)** with its **terminal ID** (the number set on the terminal). The IP address is for your reference. The MAC address is optional: left empty, it is taken from the terminal's first sign-on.
2. On the terminal, set the **server IP** to this computer's address and the port to 9870. A terminal has one server: while it points here it is no longer in UNIS, and UNIS must not be running on the same computer (it uses the same port).
3. The terminal shows as online within a few seconds. Events from people the terminal already holds arrive at once, and people with a card and an access group that covers the terminal's area are sent to it.

Security: the protocol has no password and no encryption, as with UNIS. TracRegisterOne accepts only terminals on file, by terminal ID and MAC address: a device that uses a terminal's ID with another MAC is refused and a tamper event is recorded. A MAC can be faked by someone on the same network, and anyone on that network can read the traffic, so keep terminals on a network of their own. If a terminal is replaced, tick "Forget the address on file" under Edit.

## ID cards

**ID cards** in the top menu prints identity cards from the people on file.

- **Design.** Ten designs to choose from: seven across the card (Classic, Bold, Minimal, Banner, Sidebar, Frame, Dark) and three upright (Portrait, Lanyard, Solid), in your own colour, with your own heading. An administrator saves the design for everyone.
- **Sizes and type.** The photo's size (60% to 140% of the design's own), the logo's (50% to 300%) and the QR code's (60% to 160%), the typeface (Arial, Verdana, Tahoma, Trebuchet MS, Georgia, Times New Roman or Courier New: ones every computer has, so the print matches the screen), and the type size of the heading, the name, the other details and the employee/contractor/visitor label, in points. The preview says so when something no longer fits on the card.
- **A format for each type.** Tick **Print employees, contractors and visitors in their own format** and give each type its own design and colour (or leave a type on the main design and change only its colour). A print run can mix types: each card comes out across or upright as its own design asks.
- **What shows.** Tick what the card carries: photo, name, user number, employee/contractor/visitor, occupation, department, branch, company, valid-until date, a QR code of the user number, and your logo (the one loaded under Settings).
- **Who.** Search or filter by department, tick people, and press **Print cards**: up to 200 at a time, one card per page.
- **Photos.** The card uses the photo on the person's record. Dark or washed-out photos can be evened out when the card is drawn; the stored photo is not changed.

**Printing.** Cards are printed by the browser at card size (CR80, 85.6 x 54 mm), so any card printer with a driver works. The first one aimed at is the **Zebra ZC100**: install its driver, choose it in the print window, set margins to None and scale to 100%, and switch off headers and footers. It prints one side. This has been checked as a PDF at card size, **not yet on a ZC100**: print one card and check the edges before a batch.

**AI photo retouch (optional, off by default).** An administrator can connect an outside image service (one that offers the OpenAI `images/edits` call) with their own key. Then, per person:

1. The person agrees, and whoever records that ticks the box. Without it nothing is sent. The agreement is kept with the date and who recorded it.
2. Their photo is sent to the service with a fixed instruction: a light studio retouch (lighting, skin, plain background) that keeps a true likeness and does not change the face, expression or apparent age.
3. The result is shown beside the original. It is used on the card only once someone presses **Use this on the card**; it can be discarded or redone.

The retouched copy is for the printed card only. The terminals and the person's record keep the real photo, a new photo on the record retires the retouched copy, and erasure removes all of it. Sending photos to an outside service is a decision under POPIA: check that service's terms first. This has been tested against a stand-in for the image service, **not against a real one**.

Standard and Enterprise levels (`idcards`).

## Settings in categories

Settings (under the user icon) is divided into categories, shown as a row of buttons; a category appears only when it has something for the signed-in user.

| Category | What is there |
|---|---|
| General | People settings and numbering, your licence and licence key, company name and logo, file names, database backup |
| Access | Automatic suspension and the automatic notices |
| ID Cards | The card design: the ten designs, colour, heading, font and sizes, what shows on the card, and a format for each type of person, with a live preview |
| Time Register | Shifts with their paid and unpaid breaks; pay rules, the night shift allowance and the approval rule for payroll |
| Shift Register | Roster checks, employment categories (weekly hours and order), demand, rotating patterns, roster cost, access from the roster, and the employee self-service switch |
| AI | The AI connection, assistants and keys; the AI photo retouch for ID cards (the switch, the image service and its key) |
| Communication | Email server, email alerts and log, WhatsApp, Telegram |
| Integration | Single sign-on, webhooks, API keys |
| Privacy and compliance | Privacy requests, certificates and permits, what happens when a person is deleted |

The Time Register and Shift Register screens under WFM now hold only the day-to-day work (timesheets, corrections, approval, the roster, requests, rolling out a pattern, filling open shifts), with a link to their settings. Time Register and Shift Register settings are for administrators. The ID cards screen under People is for printing: the preview, choosing people, retouching a person's photo with their agreement, and Print. Self-enrolment keeps its settings on its own screen under People.

## WFM: Time Register and Shift Register

Workforce management sits under one **WFM** button in the top menu, with a dashboard and two parts in the row beneath it:

- **Dashboard** opens first: Time Register and Shift Register at a glance (see below).

- **Time Register** is time and attendance: shifts, rules, timesheets, corrections and the payroll export. It is the screen that used to be called Time & Attendance; nothing in it has changed but the name.
- **Shift Register** is the roster: who works which shift on which date. This is the first stage of the Shift Register specification (v1.2).

**The WFM dashboard**

The WFM button opens on a dashboard of its own, with one group of panels for each part. Every panel has an **Open** button to the screen behind it, and a panel edged in red needs attention. It shows only the people the user may see, and anyone who may open Time Register may open it.

*Time Register*

- **Attendance today**: on time, late, not in and starting later, out of those scheduled. These are the same figures as the Attendance panel on the main dashboard.
- **Hours worked, last 7 days**: a column a day, split into normal, overtime, and Sunday and holiday time.
- **Timesheet hotlist, last 7 days**: how many people have a day that needs a look, and the four most common reasons.
- **Timesheets to approve (or authorise)**: days waiting, days missing a clocking, days done.
- **Overtime this week**: counted time split into planned, unplanned and not authorised, and how many people are over a limit, in overtime or approaching it.
- **Pay periods**: the period each pay group is in today and the days left in it.
- **Notes and rating, last 30 days**: notes written, documents still outstanding and the lowest ratings. Shown once note types exist.

*Shift Register* (when it is licensed and the user may open it)

- **This week's roster**: people rostered each day, open places, and places short of demand.
- **Publication**: drafts not yet published, people rostered and how many have seen their roster.
- **Roster checks**: problems that stop publication, warnings, and the first few in words.
- **Hours against each category**: rostered hours against the weekly hours of each employment category.
- **Next week**: shifts rostered, drafts, open places, and whether it has been published.
- **Roster cost this week**: forecast against the budget. For full administrators only, as on the roster itself.

The figures are read when the screen opens; **Refresh** reads them again. The dashboard changes nothing. API: `GET /api/tna/dashboard`.

**Breaks and the night shift allowance (Time Register)**

- **Paid and unpaid breaks.** A shift lists its breaks one by one, each with a name, its minutes and whether it is paid. A paid break, such as a tea break, stays in the paid hours; an unpaid break, such as lunch, is taken off them (on a day of five hours or more, as before). Two paid teas of 15 minutes and an unpaid lunch hour on 08:00 to 17:00 is 8 paid hours; one press sets exactly that. Where "do not pay time off site" is on, time away up to the paid breaks is allowed before anything more is deducted. Existing shifts keep their single unpaid break until changed, with the new **Change** button.
- **Night shift allowance.** Under Pay rules, set the two times the allowance runs between, and what it adds. Time worked inside that window is counted on the timesheet (`nightMin`), in the period summary, and in the payroll export as `nightAllowanceHours` with `nightAllowanceRate`. The window is its own: a night shift from 18:00 to 06:00 with an allowance from 22:00 earns it for 8 hours, not 12. It counts the time between first clock-in and last clock-out that lies in the window, never more than the hours worked; it does not know when in the shift an unpaid meal was taken. With both times empty there is no allowance and nothing changes.
- **How time is shown.** Under Pay rules, choose how time worked, overtime, late and early are shown: minutes (510), hours and minutes (8:30) or hours and decimals (8.50). It applies to the timesheet and summary on screen, the Time Register reports, and their CSV, Excel and PDF files, and the column headings name the unit. Left on Standard, nothing changes: reports show hours as decimals and late and early in minutes. The payroll export has its own setting beside it, and stays in hours and decimals unless changed.

**Approving timesheets (Time Register)**

- **Approve the period.** An administrator approves every day in the period shown that has passed. A person with a missing clock-in or clock-out in the period is left out whole and named, to be corrected and approved after.
- **Kept as approved.** An approved day is stored exactly as it stood: a late clocking, a change of shift, roster or pay rule afterwards does not move it. It shows who approved it and when.
- **Locked.** An approved day cannot be corrected until **Take approval off** is used for it; it is then worked out afresh.
- **Payroll can wait for it.** With "The payroll export needs every day in the period to be approved first" ticked under Pay rules, the export is refused, naming people, while any worked, absent or incomplete day in the period is unapproved. The period summary shows the approved days and the days still to approve for each person.
- One step of approval by an administrator, for everyone in the period at once, unless authorisation in levels (below) is switched on. Not yet: the employee confirming their own time, or disputes.

**Rules from the legacy Time Register: rounding, counting the day against the shift, pay groups and pay periods, period overtime**

The first stage of bringing Time Register Business 7 (the Visual Basic product) into Time Register. Everything here is off until it is set, so existing timesheets do not change.

- **Rounding of clockings** (Settings, Time Register). The first clock-in, the last clock-out and the time worked can each be rounded to 5, 6, 10, 15, 30 or 60 minutes, with a rounding point: with 15 minutes and "up from 8", 07:52 counts as 07:45 and 07:53 as 08:00. The clockings are kept and shown as they were made; only the hours worked out from them change. Late and early are measured from the rounded times.
- **Counting the day against the shift** (three ticks on each shift, under "Counting the day").
  - *Count from the shift start*: time clocked before the shift starts is not counted (the legacy "calc from").
  - *Extra time only after the shift end*: paid time up to the shift's end is at most the shift's own paid time, so an early start or a short lunch adds nothing; time worked after the shift's end is added on top (the legacy "calc to").
  - *Time late cannot be made up inside the shift*: paid time up to the shift's end is at most the shift's paid time less the time late (past the shift's grace). Time after the shift's end still counts.
- **Pay groups** (Settings, Time Register). The people paid on the same cycle: weekly, fortnightly or monthly, chosen by department or branch, with one group that can take everyone else. A person belongs to the first group that names theirs. The API also takes people by id.
- **Pay periods.** Added for a group in a run (so many weeks, fortnights or months from a date). A monthly period from the 1st is the calendar month; from another day, such as the 26th, it runs to the day before in the next month. Periods of one group may not overlap. Removing a period never touches a timesheet.
- **Period overtime.** A pay group can have the normal hours for one pay period, for example 45 for a week. Normal time above it in the period is paid as overtime. *Grace*: normal time up to so many minutes over the limit stays normal time; past it, everything above the limit is overtime. *Back-fill*: when normal time is short of the limit, overtime worked in the period is moved into normal time to make it up.
- **On the Time Register screen**, "Pay period" shows the period's summary for the people of its pay group, with what was moved to overtime or back-filled, and gives the payroll export for that period. That export is refused on the same grounds as the ordinary one: a missing clocking, or days not approved or sealed where that is required. The ordinary timesheet, summary and payroll export by dates are unchanged and do not apply period overtime.
- Where it differs from the legacy product: the legacy grace left the hours between the limit and the grace unpaid, which is not copied; rounding is applied to the first clock-in and last clock-out, not to every clocking in between; back-fill uses overtime only, not Sunday or public holiday time; and leave does not reduce a period's limit yet.
- Still to come from the legacy product: automatic shift recognition, per-employee overtime categories by day of the week, break times of day, leave hours and note types with ratings, activity codes and job costing, the named payroll formats, and an import from a legacy database.
- Checked by automated tests (`test/payperiods.test.ts`) and in a browser on the demo data. **Not yet tried on a live site or compared day for day against the legacy program, and the rules are not legal advice: check them against your policies and the BCEA.**

**Payroll file formats of the legacy Time Register (v0.97.0)**

Six of the legacy payroll files, made for a pay period: on the Time Register screen, Pay period, choose the format and "Download in this format" (administrators). Each is refused on the same grounds as the payroll export (a missing clocking, or days not approved or sealed where that is required), and each download is on the audit trail.

- **Ten columns of hours.** The legacy files carry Normal, OT1, OT2, OT3, Other and five extra columns. Under Settings, Time Register, Payroll file formats, give each hour category its column. Time with no category goes by default: normal to Normal, overtime to OT1, Sunday and public holiday time to OT2, the night allowance to Other. Hours in a category with no column are left out of the files, and the download says for whom.
- **Time Register standard (`Pay.txt`).** One line per person: the employee number filled to six characters with zeros or spaces, then the columns as `  008.50`, the five extra columns when any is in use, and the closing `  000.00,00`.
- **Paywell (`transpay2.txt`).** A fixed-width line for each person and column that has hours and a Paywell code, with the payroll number and codes from the settings. The cost code on the line is the person's cost centre; someone with none is left out and listed.
- **Nautilus (`Nautilus.txt`).** For a pay period of exactly 7 days: normal hours a day, and a second line with sick days (`S`) and other hours (`X`). A sick day is a day with a note of the type whose code is SICK; its hours are those added by hand for that day, or the shift's hours. "Other" is the night allowance time of the day.
- **Adcorp (`AdcorpExport.csv`).** For a pay period of exactly 7 days: quoted fields with the employee number, the cost centre as the assignment reference, the week-ending date, the hours, and the first clocking, time away and last clocking of each day.
- **DWAF (`DWAFPayRollExport.csv`).** Fills its columns by the name of the pay group (Admin hourly, Construction hourly, Admin monthly, Construction monthly, Technical) and by a cost centre of "Contract" or "Contract Alt", as the legacy file did with the report centre. Time short of the pay group's normal hours goes in the two "payment" columns.
- **VIP leave batch (`LEAVE.ASC`).** One fixed-width line for each note in the period whose note type has a VIP leave type and reason (set beside the formats), with the VIP company code, one day taken, whether the document was received, its reference, issuer and practice number, and the note's text.
- **Where they differ from the legacy files, and what to check.** The legacy program read fields TracRegisterOne does not have under the same names: Adcorp's temp number, assignment reference and clock group; DWAF's report centre; Paywell's and Buildsmart's cost code from an activity. The employee number and the cost centre stand in for them as said above, and Adcorp's clock group is left empty with no second ".0" control file. VIP leave always writes one day taken. **Compare a file with one from the legacy program, or load it into a test company in the payroll package, before using it for a pay run.**
- The files that cost hours to activities (Paywell by activity, VIP job costing, Emwin job costing, Buildsmart) are described under "Job costing" below.
- **Not built:** PayRollTranslator, whose source was not supplied.
- Checked by automated tests that pin each file character for character against the legacy code's layout (`test/payformats.test.ts`), and in a browser on the demo data. **Not yet compared with files produced by the legacy program itself.**

**Automatic shift recognition (Time Register, v0.96.0)**

For people who do not work one fixed shift and are not on a roster: the shift of a day is chosen from where their clockings fall. Off until an administrator ticks "Recognise shifts from the clockings" under Settings, Time Register.

- **Profiles.** A profile is for a set of people, chosen by department or branch, with one profile that can take everyone else (the API also takes people by id). A person belongs to the first profile that names theirs. Up to 100 profiles.
- **Rules.** A profile holds rules, tried from the top (the arrows change the order). A rule names a shift, the days of the week it may apply on, whether it may apply on a public holiday, and 1 to 8 time bands. It gives the day its shift when there is a clocking in every band: a clocking between 05:00 and 07:00 and another between 13:30 and 15:30 for an early shift, say. On a public holiday only rules ticked for holidays are tried, whatever the weekday.
- **Night shifts.** A band that is earlier in the day than the one before it is on the next day: 21:00 to 23:00, then 05:30 to 07:30, is that evening and the morning after. The morning clocking of a recognised night shift is not offered to the next day's rules, so it is not read as an early start as well.
- **What the shift then decides.** Everything a shift decides: the hours due, late and early, breaks, break times of day, overtime and its authorisation, and the counting rules. The timesheet marks the day as recognised, and "Clockings of a day" says so beside the shift.
- **What wins.** A published roster wins over recognition. A day no rule fits keeps the shift on the person's record, or has no shift where there is none. A day with no clockings is judged against the shift on record, as before.
- A shift that a rule names cannot be deleted until it is taken out of the rules. Recognition looks four days back from the period asked for, so a run of night shifts is recognised the same whatever dates are shown. Days already approved or signed stay as they were approved.
- Where it differs from the legacy product: a rule chooses one of your shifts instead of carrying its own targets and hours; there is no "reverse the order after a night shift" setting (the morning clocking of a night shift is set aside instead); and profiles are by department or branch, not a tick on each employee.
- Checked by automated tests (`test/recognise.test.ts`) and in a browser on the demo data. **Not yet tried on a live site.**

**Single clockings by hand, and break times of day (Time Register, v0.95.0)**

- **Clockings of a day** (Time Register screen, administrators). Choose a person and a day to see every clocking that counts towards it: the time, the terminal, whether it is a clock-in, a clock-out or a plain clocking, and whether it is used for the hours. Where a time clock was used that day the clock decides the hours, and the entry and exit readers are listed as not used.
  - *Add a clocking* that is missing, at a time, as a clock-in, a clock-out or a plain clocking that takes its turn with the others, with a reason. For a night shift, tick "the next day" for a time after midnight.
  - *Leave out* a clocking made by mistake, with a reason; *Count again* puts it back. A terminal's clocking is never deleted: it stays in the door history and in this list.
  - *Remove* a clocking that was added by hand.
  - A day changed this way shows as edited on the timesheet. A day that is approved or signed refuses changes until the approval is taken off or the timesheet is sent back. Every change is on the audit trail. "Correct a day" (first-in and last-out) still works as before and wins over the clockings where both are used.
- **Break times of day** (each shift, under "Counting the day"). Up to 8, each from a time to a time, at most 4 hours. A clock-out inside one counts as made at its start, and a clock-in inside one as made at its end, so nobody gains or loses by clocking a few minutes into a break. It applies to the first clock-in, the last clock-out and the time away in between; the clockings shown stay as they were made. This is separate from the shift's breaks in minutes, which still say what is paid and unpaid.
- **Privacy.** Clockings added or left out by hand for a person are in the copy of their information and are removed when the person is erased.
- Checked by automated tests (`test/clockings.test.ts`) and in a browser on the demo data. **Not yet tried on a live site.**

**Employee notes, note types and the rating (Time Register, v0.94.0)**

- **Note types** (Settings, Time Register). The client's own kinds of note: sick, absent without leave, late, a warning, a commendation. No limit on how many. Each has a code, a name and points (negative for a mark against the person, positive for one in their favour), and can: reset the rating; expect a document such as a sick note; and be linked to an hour category. "Add the usual ones" puts in leave, sick leave, absent without leave, late, warning, commendation and rating reset, to change as you like.
- **Writing a note** (Time Register screen, "Employee notes and rating"): people, a type, the day and the text. A type that expects a document records whether it was received, with its reference, who issued it and a practice number; a note whose document is outstanding shows a button to mark it received. With a type linked to an hour category, hours given with the note are added to that category for the day as well. Operators may write notes, for the people they may see; removing a note, and resetting, are for administrators.
- **The rating.** A person's rating is the sum of the points of their notes, in date order, since the last note of a type that resets it. The rating report lists everyone on time and attendance, lowest first, with the number of notes, the last note and the date the rating counts from. "Reset ratings" writes a reset note for everyone whose rating is not nought; earlier notes are kept.
- **Reports.** Notes for the dates at the top of the screen, and the rating, each on screen and as CSV.
- **Privacy.** A person's notes and the hours added for them by hand are in the copy of their information, and are removed when the person is erased; an erased person is also taken out of any pay group that names them. Notes can say something about a person's health (a sick note, who issued it): keep the text to what is needed, and check your retention policy.
- What it does not do yet: notes do not show on the timesheet or change a day's status (an absence with a note is still listed as absent); there are no leave balances (what leave pays, and the balance, stay with payroll); and no document is stored, only that it was received.
- Checked by automated tests (`test/notes.test.ts`) and in a browser on the demo data, as an administrator and as an operator limited to a region. **Not yet tried on a live site.**

**Hour categories (Time Register, v0.93.0)**

The client's own list of the kinds of hours it pays or records, in place of a fixed set such as Normal, OT1, OT2, OT3 and Other. With no categories set up, nothing changes.

- **No limit on how many.** Settings, Time Register, Hour categories: each has a code (unique, as it goes to payroll), a name, a rate as a multiple of the hourly rate, an optional payroll code, and a Retired tick. The list has a search box, and "Add many at once" takes a pasted list, one category a line: `code, name, rate, payroll code`. The whole list is saved in one go, which the server's 1 MB limit on a request caps at several thousand categories; nothing else limits the number. Tested with 250, and in a browser with 150.
- **What time goes to which category.** Normal time, overtime, Sunday time, public holiday time and the night allowance each go to a category you choose, and overtime can go to a different category by the day of the week it was worked on (Saturday at one rate, say). A pay group can have its own choices over the general ones. Time with no category chosen is listed under its own name (NORMAL, OVERTIME, SUNDAY, HOLIDAY, NIGHT), so nothing is lost.
- **Hours added by hand** (Time Register screen, "Hours by category"): choose people, a category, a run of days, the days of the week and hours a day, with a note. For leave, sick leave, bulk hours, allowances and the like. They are added to the time worked and never taken from it. A day that is approved or signed takes no more, and is counted as left out. Each can be removed. Adding and removing are on the audit trail.
- **Totals.** "Show hours by category" lists, for the dates at the top of the screen, each person's hours per category: worked, added and total, with a CSV. On the Pay period card, "By category" does the same for a pay period with the pay group's allocation and its period overtime applied: time moved to overtime goes to the overtime category, and back-fill is taken from the overtime categories with the lowest rate first. "Payroll by category (CSV)" is one line per person and category with the payroll code, rate and hours, refused on the same grounds as the payroll export.
- **Removing a category** that has time allocated to it, or hours added by hand, is refused: retire it instead. A retired category takes no new hours and still shows in earlier periods.
- What it does not do yet: allocation per employee (it is general or per pay group); allocation per shift; a balance for leave categories; hours taken off a category; and the ordinary timesheet, summary and payroll export by dates still show the built-in kinds of time.
- Checked by automated tests (`test/hourcats.test.ts`) and in a browser on the demo data. **Not yet tried on a live site.**

**Overtime: what a shift allows, authorisation, limits and who is approaching them (Time Register, v0.91.0)**

- **Each shift says what happens to overtime** (Settings, Time Register, Shifts). This covers time past the shift and work on a rest day, a Sunday or a public holiday.
  - *Counted automatically*: as the pay rules say, as before. This is what every existing shift does until it is changed.
  - *Not allowed: ignored*: the time is recorded as worked but not counted, and the day goes on the hotlist.
  - *Must be authorised beforehand*: it counts only as far as it was authorised no later than the day itself. Afterwards only a full administrator can authorise it.
  - *Authorised afterwards*: it counts as far as it is authorised, before or after the work. Until then it shows as not authorised.
  - *Starts after so many hours worked*: for example 8. Left empty, overtime starts after the shift's own paid time.
- **Authorising.** On the Time Register screen, **Overtime**: choose people, a day or a run of days, and hours a day, with an optional reason. Who may: a full administrator, and the users named for the person's timesheet authorisation group. 0 hours takes an authorisation off. A day that is already signed or approved is left as it is.
- **Planned and unplanned.** Overtime authorised by the end of the day itself is **planned**; anything else that counts is **unplanned**, including overtime a shift counts automatically without an authorisation. The timesheet, the overtime report and the summary show both, with what was worked but not authorised and what was ignored.
- **Limits** (Settings, Time Register, Overtime limits). Per week or per month, with separate hours for planned and unplanned overtime, for: one employee; a shift; a group (the timesheet authorisation groups serve as workgroups); the employees of a supervisor, manager or regional manager (the people in the groups that name that user); or everyone. An authorisation that would take a limit further over is refused, naming the limit; a full administrator can authorise over it, and that is on the audit trail. Planned overtime authorised for the days ahead counts against the planned limit at once.
- **Overtime against limits** (report on the Overtime card, with CSV): each limit with its period, people, planned and unplanned time used against the limit, time not authorised, percent, and whether it is within the limit, approaching, at or over it.
- **Who is approaching overtime** (report, with CSV): for the week of the date chosen, each person's paid time against the normal week (45 hours unless changed), the time to go before overtime, planned and unplanned overtime so far, overtime not authorised, overtime authorised ahead, and the tightest limit that covers them. It lists people at 80% or more (changeable) of the normal week or of a limit, people already in overtime, and people over a limit. A user named in authorisation groups sees their own people.
- The hotlist has two more kinds: **Overtime not authorised** and **Past a shift with no overtime**.
- What it does not do: overtime is still worked out per day, not per week, so the normal week is used by the approaching report only. A limit cannot stop overtime that a shift counts automatically; it reports it as over. The shift used to decide whether a late authorisation is allowed is the one on the person's record, not a rostered one. There is no request from the employee and no email to the authoriser.
- Checked by automated tests and in a browser on the demo data. **Not yet tried on a live site, and the rules are not legal advice: check them against your policies and the BCEA.**

**Timesheet hotlist (Time Register, v0.90.0)**

Managing by exception: the hotlist at the top of the Time Register screen lists only the days that need someone to look, so a clean timesheet takes nobody's time.

- **What puts a day on it.** A missing clock-in or clock-out; an absence with no leave on record; no shift to measure the hours against; late; left early; short time (paid time below the shift by a set number of minutes, 15 unless changed under Pay rules); overtime; work on a rest day, a Sunday or a public holiday; and a correction made by hand. Each day shows every reason, with the time involved.
- **Whose days.** A user named in a timesheet authorisation group, at any level, sees the people of those groups, and can switch to everyone they may see. A user named nowhere sees everyone they may see. The groups work for this whether or not authorisation in levels is switched on.
- **Working through it.** The heading says how many people need a look and how many are clear. Buttons show one kind at a time, with a count on each. An administrator's **Correct** fills in the correction form for that person and day. Where authorisation in levels is on, each day shows the level it is waiting for. A sealed day leaves the list; days that have not ended are not on it.
- **File.** Download CSV gives the list as shown, with time in the format chosen under Pay rules.
- It lists what the clockings and the shift show. It does not know about arrangements made by word of mouth, and overtime is listed whenever the pay rules count any, not only when it was not agreed beforehand: there is no record of agreed overtime to check against yet.
- Checked by automated tests and in a browser on the demo data. **Not yet tried on a live site.**

**Timesheet authorisation in levels (Time Register, v0.89.0)**

For timesheets that several people must authorise in turn, such as a supervisor, a manager, a regional manager and HR. It is set up under **Settings, Time Register**, and is off until an administrator switches it on; while it is on it takes the place of the one-step Approve.

- **Levels.** Up to six, named by the client, in the order they sign.
- **Groups of employees.** A group is a set of departments and branches. For each level, the group names the users who may sign it; any one of them is enough, so several supervisors or HR officers can share the work. A person belongs to the first group that has their department or branch. Someone in no group can be authorised by a full administrator only.
- **Signing.** On the Time Register screen, "Timesheet authorisation" lists each person with the days each level has signed. **Authorise the days waiting for me** signs the next level of every day that is waiting for that user, for the people ticked or for everyone listed. Levels go in order: a manager cannot sign a day before a supervisor has. A user named for a level can sign whatever their user type, including a view-only one. A full administrator may sign any level, and all remaining levels at once.
- **Kept, then sealed.** The first signature keeps the day exactly as it stands: a late clocking, a change of shift or a correction no longer moves it. The last signature **seals** it. A sealed day's hours cannot be changed; only notes can be added, by the people named for that group, and they show on the timesheet with who wrote them.
- **Sending back.** Until a day is sealed, anyone named for the group can send it back with a reason: the signatures come off and the day can be corrected and is worked out afresh. A sealed day stays sealed, unless "A full administrator may reopen a sealed timesheet, with a reason" is ticked.
- **Payroll waits for the seal.** While levels are on, the payroll export is refused, naming people, until every worked, absent or incomplete day in the period is sealed. Days approved in one step before levels were switched on count as sealed.
- **A missing clocking holds a person back.** As with one-step approval, a person with a missing clock-in or clock-out in the period is left out whole and named, until it is corrected.
- **Time format in the payroll export.** Under Pay rules, "In the payroll export" sets hours and decimals (as before), hours and minutes, or minutes; the column headings then name the unit.
- Every signature, send-back, note and change of the set-up is on the audit trail.
- Not yet: the same person being stopped from signing two levels of one day, an email to the next level when a timesheet is waiting, a deadline per level, and the employee's own confirmation.
- Checked by automated tests and in a browser on the demo data. **Not yet tried on a live site.**

**Employee self-service (off until an administrator switches it on)**

- **Signing in.** Employees open `/me?t=<company code>` on their phone, give their email address or employee number, and get a 6-digit code at the email address on their record, or by Telegram if they have linked it and there is no mail. No passwords. A code lasts 10 minutes, works once, ends after five wrong tries, and at most three are sent to a person in 15 minutes. The answer is the same whether or not the person is on file, so the page tells a stranger nothing. A session lasts 12 hours and ends at once if the person is suspended or self-service is switched off. Sessions are kept in memory, so restarting the server signs everyone out.
- **Who can use it.** Employees and contractors who are active and linked to time and attendance, and who have an email address on their record (or linked Telegram). Two people sharing one email address cannot sign in by it; they use their employee numbers.
- **What they see.** Only their own published shifts, week by week, with times, breaks and the planner's note; the published open shifts they could take; their own requests; and their own leave on file. Never a draft, and nothing about anyone else.
- **What they can do.** Confirm they have seen the roster (the planner sees "12 of 30 have seen it" and a tick by each name; a new publication asks again). Ask for an open shift. Ask to give a shift back. Ask for leave. Withdraw a request not yet answered.
- **Nothing changes until a planner answers.** Requests appear under Shift Register, "Employee self-service". Approving leave records it; approving a shift request puts the change on the roster as a pending change that still has to be published. Declining needs a reason. The employee is told the answer by the same channel.
- **Not yet:** swapping a shift directly with a named colleague, WhatsApp codes (WhatsApp only allows approved templates, and an authentication template has not been set up or tested), SMS, clocking from the phone, and timesheets or pay on the employee's page.
- In the demonstration (`ACCESSCTL_DEMO=1`) there is no mail server, so the code is shown on the screen. That never happens on a real system.

**What Shift Register does now**

- **A week at a time.** People linked to time and attendance down the side, Monday to Sunday across, public holidays marked. Step a week back or forward, or jump to a date. Search, filter by department, or show only the people on the roster.
- **Shifts on dates.** Click a day to give a person one of the shifts set up under Time Register. Night shifts show "(next day)".
- **Split shifts.** The small **+** under a shift adds another shift on the same day, up to three, for work in parts such as a breakfast and a dinner service. The parts may not overlap. The gap between them is not treated as rest between shifts, and Time Register treats the day as one, from the first start to the last end, with the gaps unpaid: the scheduled hours are the sum of the parts, lateness is measured against the first start and leaving early against the last end. Access around each shift opens for each part. "Fill open shifts" and rotating patterns still give one shift a day.
- **Open shifts.** A row at the top holds shifts nobody has yet, with a number of places and a note. Open one to give it to a person.
- **Draft, then publish.** Everything you add or change is a draft, drawn with a dashed edge. An administrator publishes the week. A published shift is never overwritten: a change or a removal waits beside it, the published one stays in force, and either can be undone. Every publication is kept as a numbered version listing what was added, changed and removed, by whom and when.
- **Checks.** One person on two shifts at once stops publication. Too little rest between shifts and too many rostered hours in a week are warnings, with limits you set (12 hours and 45 hours to begin with). The checks look across the weeks either side. The limits are a starting point, not legal advice: set them to your own policies and agreements.
- **Copy the week before** into the week shown, as drafts. What is already there is skipped and the reasons are listed, so copying twice adds nothing.
- **Employment categories.** Every person can be Permanent, Permanent Part Time, Part Time, Casual or Seasonal (the list under their name on the roster, a bulk setter for everyone searched and filtered, or a `category` column on import). Each category has the **weekly hours** its people are rostered for, and the categories are kept in **the order they are given work**; an administrator sets both. The roster lists people in that order, shows each person's hours against their category's ("16 of 40 h"), and a table shows, per category, the people, the hours rostered against the hours due, and how many are still below theirs. Rostering someone above their category's hours is a warning.
- **Fill open shifts by category.** Gives the week's open shifts to people as drafts: the first category until each of its people has their weekly hours, then the next category, and so on. Within a category the person with the fewest hours goes next. Nobody gets two shifts on a day, a shift that overlaps another, less than the set rest, or more than the weekly limit. People with no category get none. It reports what each category received and what is still open. It does not yet look at skills or cost.
- **Availability and leave.** Click a person's name on the roster. *A normal week*: for each day, any time, not available, or only between two times. *Leave and other time off*: dates, with the kind of leave (annual, sick, family responsibility, unpaid, study, other) or "not available", and a note. The roster shades those days. A shift on a day of leave **stops publication**; a shift outside someone's availability is a **warning** the planner may overrule. "Fill open shifts" leaves people out on days they are away. In Time Register a day of recorded leave shows as leave, not as absent; what leave pays and the leave balance stay with payroll. Leave is recorded by a planner and counts as approved: there is no request-and-approve step yet.
- **Rotating patterns.** A pattern is a repeating cycle of shifts and days off, such as two day shifts, two night shifts and four days off (a cycle of eight). An administrator builds and names patterns; a planner rolls one out over 1 to 12 weeks for the people listed on the roster (as searched and filtered). It adds drafts only, and leaves alone any date a person already has a shift on or is on leave, so rolling out twice adds nothing. For crews that follow one another, choose the day of the cycle the first Monday falls on, and optionally move each next person a number of days further into the cycle. The usual checks (rest, weekly hours, clashes) then apply to what it added.
- **Access from the roster (off until an administrator switches it on).** Link a shift to an access profile. When a week is published, each person rostered on that shift is moved to that profile for the day, by dated entries on the profile roster under Access, where they can be seen. The profile's own schedule decides the hours the doors open, so the time allowed before and after a shift is set there. The change happens at the start of the day; after a night shift the person keeps that profile for the following day. A day without a shift, in a week they are rostered, can mean stay as they are, their own access groups only, or a profile you choose. With no roster the week after, they return to the profile they had before the roster took over. Only today and later is changed, drafts never change access, a week that is over changes nothing, and access never adds or removes paid time. 
  - *A profile per branch.* Each shift has a profile for everyone, and can have a different one for each branch (the branch on the person's record), for sites with their own doors.
  - *For the whole day, or around each shift to the minute.* In the second mode the person is on the shift's profile only from a set number of minutes before the shift to a set number after it (30 and 30 to begin with), and on the "without a shift" choice the rest of the time. Each start and end is a change sent to the terminals, so a large shift changing at once takes them a little while to catch up.
  - *Approved overtime.* On a published shift, an administrator sets "access stays open until" a later time. It takes effect at once, changes access only and never paid time, and can be put back to the shift's end.
  - *A record of every change.* "Access changes from this roster" lists each change the roster asked for, with who, when, which profile, which roster version, and its state: waiting for its time, in force, refused (with the reason), ended, or withdrawn because a later publication replaced it. A change in force shows whether it is on the terminals yet, and the terminal's own error if not.
  - *Notices.* A change that is refused, or that has not reached a terminal after two minutes, goes by email to the users chosen for "An access change from the roster that was refused or has not reached a terminal" under Settings. The roster stays as published either way.
- **Demand.** An administrator enters how many people each shift needs on each day of the week. The roster shows where a day is short, and "Add open shifts" adds open places for exactly what is missing beyond the people rostered and the places already open, as drafts, ready for "Fill open shifts by category". Running it twice adds nothing.
- **Roster cost (full administrators only).** An hourly rate for each employment category, a person's own rate where it differs (set where their availability is), and a budget for a week. The roster then shows the forecast cost of the week, of each day and of each category, and how far it is over or under the budget. Sundays and public holidays use the rates under Time Register. People with no rate are left out and counted. Rates are stored encrypted, shown to nobody else, and never written to the audit log. It is a forecast of the planned shifts only: no overtime, allowances or deductions, and not what payroll will pay.
- **Fatigue.** Besides rest between shifts and hours in a week, the roster warns when someone works more than a set number of days in a row (6 to begin with) or night shifts in a row (4), counting across weeks. These limits are yours to set and are not legal advice.
- **How the work is shared.** A table of hours, shifts, night shifts and weekend days for each person over the last 2 to 12 weeks, beside the average of their category, with large differences marked.
- **Who may do what.** Anyone who can see WFM sees the roster. An operator drafts. An administrator publishes and sets the limits. A user limited to some people sees and changes only those, and cannot publish.

**How it drives Time Register.** Time Register uses the roster that was last published, never a draft. In a week where a person has at least one published shift, the roster decides their shift for each day of that week, and a day with no shift is a day off ("rostered off"), not an absence. In a week with no roster for them, the fixed shift on their record applies as before. Late, early, overtime and the night-shift rule all follow the rostered shift.

**Not built yet** from the specification: employment profiles and pay rules by agreement, leave requests and balances, direct swaps between colleagues, swaps and claims on open shifts, notifications and acknowledgement, an optimiser that weighs cost, skills and fairness together, mobile clocking and geofences, and approval by line managers and employees.

Checked in a browser on the demo data and by automated tests. **Not yet tried on a live site.** Standard and Enterprise levels (`shiftreg`); Time Register stays in every level (`tna`).


### Smaller items from the legacy Time Register (v0.102.0)

- **Changing a clocking's direction.** On "Clockings of a day" a clocking can be made to count as a clock-in or a clock-out, whatever the terminal said: for someone who used the exit reader on the way in. A reason is required, the door history is untouched, "As the terminal said" gives it back, and it is refused on an approved or signed day like every other change to clockings.
- **Virtual clockings** (Settings, Time Register): for people who do not clock, chosen by department, branch or name. On each day their shift is scheduled, once the shift is over, they are given a clock-in at its start and a clock-out at its end, so the day counts as worked for its scheduled hours. A day with a real clocking, a correction or recorded leave is never filled in; a public holiday is left alone unless you say otherwise. Nothing is written to the door history, and the timesheet marks the day "virtual clockings". The legacy program listed each date and time by hand in its Human Resources program, whose source was not supplied; here it follows the shift.
- **Clocking colours** (Settings, Time Register): up to ten zones of the time of day, each with a colour, for clock-ins, clock-outs or both; a zone may run past midnight. On the daily timesheet on screen a first clock-in or last clock-out inside a zone is shown in that colour, with a key underneath; and time worked can be shown in red where it is short of the day's schedule. Colours are not printed or exported.
- **Employee notes on the timesheet.** The notes of a day (sick, AWOL and so on, with their text) show in a column of the daily timesheet, on screen and in its CSV.
- **Three more reports**, on the Time Register screen and under Reports (PDF, Excel, CSV, scheduled by email):
  - **Scheduled work**: every day a person was scheduled, with the scheduled and worked time, the time over or short, and the outcome (worked, worked short, absent, missing a clocking, on leave).
  - **Unscheduled work**: time worked on a day with no shift: a day off, a rostered day off, a Sunday or a public holiday.
  - **Breaks**: how many times a person clocked out and back in, the time away, the break the shift allows, and the time over it; "no break clocked" where none was.
- **The daily timesheet now always shows the clock-in and clock-out columns.** Before, they went missing from the screen whenever the first person listed was absent that day.

API: `POST /api/tna/clockings/set` with `direction` (`in`, `out` or `reset`) and `note`; `GET/POST /api/tna/virtual`; `GET/POST /api/tna/zones`; `GET /api/tna/report/scheduled|unscheduled|breaks`.

### Rules for one person (v0.101.0)

From the legacy Time Register's employee record: where one person's time is worked out differently from everyone else's. Set under **Settings, Time Register, Rules for one person**, for one person or for several at once. Every part is optional; a person with no rule, or a part left empty, follows the site's rules, their shift and their pay group exactly as before.

- **How the day is counted**: first clocking to last (time off site is paid), or only the time between clocking in and out. This takes the place of the site's own setting for that person, either way round. (Legacy "CalcFirstLast".)
- **Bonus break time**: so many minutes of the shift's unpaid break are paid to this person.
- **Normal time up to** so many hours on a day of the week; the rest of that day's normal time is overtime. (Legacy "pay overtime after".) It applies on working days of the shift, and shows everywhere: timesheet, payroll, reports.
- **Normal time counts as** another hour category on a day of the week or on a public holiday: a Saturday's normal time as "Saturday time", say. (Legacy "normal as".)
- **Overtime goes to** an hour category of this person's own, in general or by the day of the week; and likewise their Sunday, public holiday and night time.
- **A limit on normal time in a pay period** of this person's own, in place of the pay group's. (Legacy "personal spill-over".)
- **Leave reduces the limit**: an hour category can be marked "Reduces the period limit" (Settings, Hour categories). Hours added by hand in such a category take that much off the person's limit for that pay period, so a 40-hour week with a day's leave turns to overtime after 32 hours worked. (Legacy "ReduceMax".)

The category parts act on hours by category, the pay period card's "By category", job costing and the payroll file formats; they need hour categories to exist. A change applies to days not yet approved: an approved day stays as it was approved. A person's rule is in the copy of their personal information and goes with their erasure, and every change is audited.

API: `GET /api/tna/personrules` (everyone's, or `?personId=`), `POST /api/tna/personrules` with `personIds` and `rule` (an empty rule takes it off).

### Job costing (v0.100.0)

From the legacy Time Register's "activity mode": it says what each day's hours were for, so they can be costed to a job. It is off until switched on under **Settings, Time Register, Job costing**, and it never changes anyone's hours.

- **Activities** are kinds of work (Cleaner, Driver, Packer), each with a code, a name and the **job reference** the payroll or costing system knows it by. There is no limit on how many; they can be pasted in many at a time. An activity that has days costed to it cannot be removed, only marked retired.
- **Terminals** can carry a **project code** (the site or contract the terminal stands at) and can **stand for an activity**.
- **Each day a person worked is costed** to what was set by hand; failing that, to the terminal of the day's first clocking (its activity and its project); failing that, to the person's **usual activity**. A day nothing speaks for is still counted, under "(no activity)", so no hours go missing.
- **By hand** (Time Register screen, "What a person's day was for"): choose the activity and, if wanted, another project, for one day or a run of days. A day can be **shared between activities**: each extra activity is given minutes and takes that share of every kind of hours (normal, overtime and so on) in proportion; the first activity takes what is left. Minutes beyond what was worked are cut to the day. A **sealed** day can no longer be costed by hand, because its hours have gone to payroll.
- **The report** (Time Register screen, "Job costing") gives the hours by activity, by project, or by person, activity and project, in the payroll columns in use, on screen and as CSV. Anyone who may use Time Register sees it for their own people; only an administrator can cost a day by hand or set a usual activity.
- **Four more payroll files**, chosen on the pay period card like the others, and refused on the same grounds (a missing clocking, days not approved where that is required):
  - **Paywell by activity** (`transpay2.txt`): the Paywell lines, once for each activity a person worked on, with the activity's job reference as the cost code.
  - **VIP job costing** (`transpay2.txt`): per person, project and cost centre, a line for each transaction code that is set (Normal, OT1, OT2, OT3, Other). The cost centre is the activity's name, or the person's own cost centre on a day with no activity; the occupation is job cost level 4.
  - **Emwin job costing** (`transpay2.txt`): one comma-separated line per person, project and cost centre, with project, cost centre and occupation cut to 6, 4 and 4 characters as the legacy file did.
  - **Buildsmart** (`CLOCKCARDBATCH.txt`): a heading, then a line per person and activity with the contract (the job reference), the week (asked for when the file is made) and eight columns of hours.
  - Anyone the file cannot take (no job reference, project, occupation or cost centre) is left out and named with their hours, as the legacy "failed export" list did.
- A person's costing is in the copy of their personal information and goes with their erasure. Every change is in the audit trail.

What differs from the legacy program, and what to check:

- The legacy program took the activity from a code keyed in at the terminal with each clocking. The terminals here do not send such a code, so the activity comes from the terminal itself, the person or the hand costing instead.
- Costing is done on each day's hours as they stand **before period overtime** (hours moved between normal and overtime at the end of a pay period, where a pay group has a limit). For a pay group with a period limit the costing files can therefore differ from the other payroll files by the hours moved.
- Buildsmart's GL code was the employee's work group in the legacy program; here it is the person's cost centre.
- Numbers in the Emwin file are written as Visual Basic wrote them, with no nought before the point (`.5`). In the VIP file a line is written for every transaction code that is set, even where its hours are nought, as the legacy program did.
- None of these files has been compared with a file made by the legacy program. Check one against your costing package before relying on it.

API: `GET/POST /api/tna/jobcost`, `GET/POST /api/tna/jobcost/day`, `POST /api/tna/jobcost/usual`, `GET /api/tna/jobcost/report?from=&to=&by=activity|project|person` (or `period=`; `format=csv`).

## Self-enrolment from a phone

People can enrol their own face with their phone, at reception:

1. A screen at reception shows a QR code (**Self-enrol** in the top menu, then **Show full screen**). The code changes every few minutes, so a photo of it taken earlier does not work: the person has to be on site.
2. The person scans it. It opens a page on this server, with no sign-in, that asks for their **self-enrol code**: 8 letters and numbers that you give them from their record under People, or from their visit under Visitors. A code is shown once, works once, and runs out.
3. The page takes a selfie with the phone's front camera and sends it in. It becomes the person's face at the terminals and the photo on their record.

For a **visitor**, the selfie is also their check-in: the terminals let them in from that moment until the visit ends, and the host gets the usual notice. A visitor cannot do this earlier than a set number of minutes before the visit starts (15 unless you change it); before that the page tells them when to come back. All of this is set on the Self-enrol screen by an administrator: on or off, how often the QR code changes, how long a code lasts, and the minutes before a visit.

Things to know:

- The phone must be able to reach this server, so open TracRegisterOne by its network address (not `localhost`) on the reception screen. Set `ACCESSCTL_PUBLIC_URL` if the address people should use differs from the one in the browser.
- On an `https` address the page shows a live camera preview with an oval. On plain `http`, phones do not allow that, so the page opens the phone's own camera app instead. The result is the same.
- The server checks that the picture is a JPEG of a sensible size. It cannot judge whether the face is clear: a terminal that rejects the photo says so on the Sync screen.
- Guessing is limited: a code allows 6 wrong photos, and calls from one address are counted per minute.
- Enterprise level (`selfenrol`).

## The photo on a person's record

Each person can have a photo on file (**People**, **Edit**, top of the form). It is kept sealed in the database, apart from the record, and is included in a copy of the person's information and removed on erasure and with the biometrics of a deleted person. It is separate from the face the terminals match against: **Use for face recognition** sends it to the terminals too, and a face photo added from the People list or by self-enrolment is saved as the photo on file as well.

## The top menu

Related screens share one button. **People** opens People, with **ID cards** and **Self-enrol** in a row beneath the menu. **Events** opens Events, with **Alarms** and **Audit** beneath. **WFM** opens Time Register, with **Shift Register** beneath. The count of open alarms shows on the Events button from every screen. Account and Settings (Users, Devices, Sites, Sync) are under the user icon.

## Guided tours

The **? Guide** button beside your name lists a tour for every screen you have (v0.109.0): each working screen and
each of its dashboards, the In/Out board, the E-map, Meetings, the audit trail, Messages, your account, Users,
Devices, Sites and Sync, one for each Settings category, and Clients and licences for the supplier. The tours of the
screen in view come first, marked **This screen**; the rest follow in the order of the top menu, then set-up, then
Settings by category. A tour rings one control or card at a time and explains it, with Next, Back and End tour (or
Esc). The screen stays usable while a tour runs, a control your user type or licence does not have is passed over, and
going to another screen ends the tour. Tours explain; they do not press anything for you.

Not covered by a tour: what opens on top of a screen (a person's record, a device's form, a report's schedule form),
and the pages outside the application (visitor pre-registration, self-enrol and employee self-service on a phone).

For whoever adds a tour: a step names its control with a CSS selector, with `btn:Words` (the button on the screen
whose text starts with those words) or with `card:Words` (the card whose heading starts with them). A Settings tour
carries `cat`, the category it opens.

## Redundancy: an active copy and a standby (v0.113.0)

On PostgreSQL the server can run as two or more copies, of which one works and the others wait to take over.

```
ACCESSCTL_HA=1                      # on every copy, with the same ACCESSCTL_DATABASE_URL and ACCESSCTL_SECRET_KEY
ACCESSCTL_NODE_NAME=cape-a          # optional: the name shown on the health dashboard (default: host name and port)
```

- Every copy asks PostgreSQL for one lock at start. The copy that gets it is **active**: it starts the application and does all the work. The others are **standbys**: they start nothing and hold no state.
- `GET /readyz` answers 200 on the active copy and 503 on a standby. Point the load balancer's health check, and the network load balancer for VIRDI terminals, at `/readyz`, so users and terminals always reach the active copy. `GET /healthz` answers 200 on any running copy.
- When the active copy stops, crashes or loses the database, PostgreSQL frees the lock; a standby takes it within a few seconds, starts the application from the database and becomes active. A clean stop (SIGTERM) gives the lock up first.
- A copy that finds it no longer holds the lock ends at once, so two copies never work at the same time. Run each copy under something that restarts it (systemd, a container service); it comes back as a standby.
- The supplier's health dashboard lists the copies and warns when no standby is running or a standby runs another version.

Why one working copy and not several: the application keeps people, settings and each terminal's state in memory and holds the terminals' connections, so two working copies would show different data and send things twice. Active and standby gives redundancy without that; spreading the load over several working copies is a larger change that is not built.

Checked with two real copies on PostgreSQL 16: the standby refused traffic, took over about 1.6 seconds after the active copy was killed (on an empty database; a large one takes longer to start), and served the data written before. Not checked: on AWS behind a load balancer, with real terminals reconnecting, or a network failure between the active copy and the database. For that last case set short TCP keepalives on the database (for example `tcp_keepalives_idle=10`, `tcp_keepalives_interval=5`, `tcp_keepalives_count=3`), or the database may hold a dead copy's lock for minutes.

## The supplier console: staff accounts, required two-factor, a full audit trail and a health dashboard (v0.112.0)

On the supplier's account (`ACCESSCTL_PLATFORM`), the "Clients & licences" screen now opens with the health of the whole environment and carries two more cards.

- **Health of the environment.** Clients, active people, terminals online, open alarms, changes waiting to reach terminals, failed sign-ins in 24 hours and looks into client accounts in 7 days; "What needs a look", problems first, each with its client; the server (version, database and size, backup, memory, public address); and a line per client (licence, people and terminals against limits, terminals offline, changes that cannot reach a terminal, failed emails, open alarms, admins without two-factor, last event). `GET /api/platform/health`.
- **Staff and their sign-in.** Each supplier account with its type, whether two-factor is set up and its last sign-in. A platform owner can require two-factor of every supplier account: an account without it can then sign in only to set it up, and every other request is refused. `ACCESSCTL_PLATFORM_2FA=1` requires it from the server, where the screen cannot switch it off. Accounts are added under Users with the types Platform owner, Platform administrator and Platform technician.
- **Reset two-factor.** For a lost phone, an administrator resets another user's two-factor under Users (on the supplier's side, a platform owner). Never one's own; recorded as `2fa.reset`.
- **Supplier audit trail.** One list of everything the supplier's staff did: on the supplier's account (sign-ins, clients created, licences, levels, staff accounts, messages, security) and inside client accounts (each look into a client, licence changes). With a search and a CSV download. `GET /api/platform/audit`.

Not done: single sign-on for supplier accounts, an IP allow-list in the application (do this at the load balancer), alerts by email when health changes, and CPU or disk figures (take those from the host's monitoring).

## The reporting structure: printing reports by company, region, branch, division, department, work group and supervisor (v0.111.0)

Every Access, Time and Attendance and Shift/Scheduling report that lists people one row at a time can be printed by the client's reporting structure. Reports made with the report writer can too, unless they are grouped into totals.

- **Levels.** Seven are available: company, region, branch, division, department, work group and supervisor. Under **Settings, General, Reporting structure** an administrator ticks the ones the business uses and calls each what the business calls it (a branch can be a "Campus" or a "Store").
- **Views.** A view is a named choice of levels in an order, for example "Region, campus, department" or "Department and supervisor". A client keeps as many as it needs (up to 40) and marks one as offered first.
- **Print by.** On the Reports screen, "Print by" offers the views. The rows are put under a heading for each part of the business, with a count; within a part the report keeps its own order. PDF prints the headings; CSV and Excel carry the levels as the first columns so the file can be filtered and pivoted.
- **Where the levels come from.** Region, division, work group and supervisor are new fields on a person (form, CSV import, masterfile report). Region falls back to the region that holds the person's branch or department; supervisor falls back to the first supervisor named for their department, then their branch.
- **Matching a row to a person.** By the person's identity where the row has it, else employee number, else a name only one person has. Rows that match nobody come last under "Not a person on file".

API: `GET/POST /api/settings/report-structure`; `?structure=<view id>` on `GET /api/reports/<key>` and `GET /api/reports/custom/<id>/run`.

Not done yet: scheduled (emailed) reports are not printed by a view; there are no subtotals of hours per heading, only a count of rows.

## The report writer, and the five groups of standard reports (v0.110.0)

**Report writer** (Reports, Report writer) makes reports of your own. Each is a standard report with choices laid over
it: the period, which rows to keep (conditions), grouping with totals, which columns, the order, and how many rows.
Because the standard report still produces the rows, a report of your own never shows a user more than the standard
report would: the same licence level, user type and regions apply, and a report built on an administrators' report is
for administrators only.

- **Describe it in plain words.** "Employees late by more than 15 minutes last month, the worst first" becomes a
  draft with a preview. The built-in reader recognises the subject, the period, departments, branches and companies
  on file, the type of person, grouping ("per person", "by terminal"), limits ("more than 2 times") and order. It
  never guesses the subject or the period: when either is missing or could be more than one thing, it asks, and you
  press an answer or type one. Follow-up sentences change the draft. With AI answers on (Settings, AI), your AI
  service drafts instead; what it sends back is checked exactly like a report set up by hand, and it is sent the list
  of reports and their columns, never names on file or any data. AI drafting has not been tried against a live AI
  service.
- **Or set it up by hand** in the form under the conversation.
- **Who can see it:** only you, everyone, or the user types and users you choose. An administrator can see and change
  any report that is shared, never a private one. "Copy" makes your own version of someone else's report.
- **Standard reports:** an administrator can make a report a standard report. It is then listed for everyone who may
  run the report it is built on, under "Your organisation's reports" on the Reports screen.
- **Your reports** lists them. Run shows the result with CSV, Excel and PDF downloads. They are also in the report
  list on the Reports screen ("My reports", "Shared with me"). A view-only user (System user) can keep reports too.
- Saving, changing and removing a report, and every download, are on the audit trail.

Not yet: a report of your own cannot be emailed on a schedule, and a report covers 7 or 30 days, a week, a month, or
dates asked for each time, not "the last 45 days".

**The standard reports are now in five groups**, in this order: Admin Reports, System Reports, Access Reports, Time
and Attendance Reports, Shift/Scheduling Reports. New reports fill the groups that were thin:

| Group | New reports |
| --- | --- |
| Admin Reports (administrators) | System audit trail; Users (application user accounts) with type, regions, two-factor and last sign-in; User types and their rights; User activity (sign-ins, failed sign-ins, changes, downloads, days active) |
| System Reports | Device information (terminals); System parameters (how the system is set up, never a password or key); System alerts sent by email. Device success rates and System alarms moved here from Access |
| Shift/Scheduling Reports (Shift Register) | Roster (who is rostered when); Rostered shifts and hours by person; Leave on the roster. They read the published roster |

## The People dashboard (v0.107.0)

**People** in the menu now opens on a dashboard, with People, ID cards and Self-enrol beside it.

- **Who is on file**: people by type (employees, contractors, visitors), employees and contractors by status (active,
  suspended, block list, suspended by the system for no activity, planned absences), active people by department and
  by branch, and contractors by company. Click a department or branch to open People with it chosen.
- **How they get in and clock**: how many active people have a face, a fingerprint, a card and a PIN; who has none
  and so cannot use a terminal; access given (a profile, groups of their own, none); and Time Register (on it, not on
  it, on it with no shift, and by employment category).
- **Needs attention**: people with a certificate or permit expired or due, access that ends within 30 days, people not
  started yet, people away today, records to complete (no email, mobile number, photo, employee number or department),
  and visitor hosts without an email address.

A panel appears only where the licence includes its subject. A user limited to a region sees the figures for their own
people. The figures are counts and a few names; no card number, PIN or ID number is in them. Deleted people kept on
record are left out.

- Checked by automated tests (`test/peopledash.test.ts`) and in a browser on the demo data as an administrator and an
  operator limited to a region. Not yet tried on a live site.

## The Reports dashboard (v0.106.0)

**Reports** in the menu now opens on a dashboard, with the Reports screen beside it in the row beneath the menu.

- **Most popular reports, last 30 days**: the six most used, counted by runs on screen and downloads together. Click a
  report to open it on the Reports screen.
- Reports used in the last 30 days (run on screen against downloaded), day by day for 14 days, downloads by file type
  (PDF, Excel, CSV), and use by kind of report.
- **The reports you use most** and **your latest reports**: each user's own.
- **Not used in 90 days**: how many reports nobody has opened, with some of them named.
- For administrators, **reports sent by email on a schedule**: how many are switched on, how many were not sent last
  time, and what goes out next.

A user sees only the reports their user type and the licence include. What is counted is which report was used, when,
and by which user: never the filters or the contents. Counting starts with this version. So that the dashboard is not
empty on the first day, downloads of the last 90 days are read once from the audit trail, where they were always
recorded; reports only run on screen before this version were not recorded and cannot be shown. Counts are kept for 90
days. Reports sent on a schedule are not counted as use.

- Checked by automated tests (`test/repdash.test.ts`) and in a browser on the demo data as an administrator and a
  view-only user. Not yet tried on a live site.

## Messages: banners to users (v0.105.0)

A message shows as a banner at the top of every screen to the users who sign in, and stays in each user's **Messages**
list (in the menu under their name). There are two senders.

- **The supplier** (signed in to the supplier's own account, Messages): a **general message to every client**, such as
  planned maintenance, or a message to **chosen clients**, such as billing or a notice about one product. Within those
  clients it goes to all users, to chosen user types (the account owner and administrators, say), or, for one client,
  to chosen users. Platform owners and administrators send; a platform technician can look.
- **A client's administrator** (Messages): to **all users**, **chosen user types** (the client's own user types too), or
  **individually chosen users**.

**Telling users about a changed setting.** When an administrator saves something on the Settings screen, an offer
appears: "Saved: Shifts. Do users need to know about this change?" **Tell users** opens the message form with the
kind "Change" and the setting filled in; the administrator writes what changed and chooses who is told. **Not needed**
closes the offer, as does half a minute.

- **Kinds**: information, planned maintenance, change, billing, product notice, urgent. Each has its own colour; an
  urgent message is shown first.
- **From and until**: a message can wait for its start time and comes off by itself at its end. With no end it shows
  until it is withdrawn.
- **Dismiss or confirm**: a user dismisses a message for themselves. With "Each user must press I have read this",
  there is no plain dismissal, and the sender sees who has and who has not. Every dismissal and every confirmation is
  on the audit trail (`messages.dismiss`, `messages.confirm`): which user, which message, and when.
  The supplier sees counts by client, not the names of a client's users.
- **Change or withdraw**: a message can be corrected; "Show it again" brings it back for people who had already
  dismissed it. Withdrawing takes it off every screen at once.
- Every signed-in user sees and dismisses their own messages, including view-only users, hosts, and users of an account
  whose licence has lapsed (so a billing message still reaches them). Only an administrator sends.
- Text is plain text, shown as text. Sending, changing and withdrawing are on the audit trail.

The banner is read when a screen opens (at most once a minute) and every five minutes, so a new message appears within
minutes, not instantly. Messages are shown inside the system only: they are not emailed. The offer to tell users appears
on the Settings screen; settings kept on other screens (Users, Devices, alarm settings, visitor pre-registration) do
not raise it, and the administrator opens Messages there by hand.

- Checked by automated tests (`test/messages.test.ts`) and in a browser on the demo data as supplier, account owner,
  operator, guard and view-only user. **Not yet tried on a live site.**

## The assistant (v0.104.0)

The **Assistant** button at the bottom right of every screen opens a panel where a user asks "how do I…?" in their own
words. The answer is the steps, a **Take me there** button to the right screen (and section of Settings), and where the
screen has a guided tour, **Show me on the screen**. A job that only an administrator can do says so, and a screen the
user's type does not include is not offered. The assistant explains; it never changes anything, and any signed-in user
may ask, also on a view-only user type.

It works in two ways.

- **Built in** (on by default; Settings, AI, Assistant switches it off). The question is matched against about 40 help
  topics that are part of the application (`src/assistant.ts`). Nothing leaves the server and no outside service is used.
- **AI answers** (optional). The AI service words the answer from the same help topics and can draft a pay rate rule
  from a description. It needs the double knock: the supplier has enabled AI for the account, and the client's
  administrator switches it on with the client's own key. Claude (Anthropic) is the default; a service with the OpenAI
  chat format can be used instead. The address must be https and is refused if it is a private address.

What goes to the AI service: the user's question and the last few turns, the help topics, the list of what a formula
may use, and the codes and names of the hour categories and note types. **No person, clocking, visit or timesheet is
sent**, but a user can type anything into a question, so tell users not to type personal details. The audit trail
records that the AI service was used, never what was asked. The key is stored encrypted and never shown again. If the
service fails or answers in the wrong form, the built-in answer is given with the reason.

- Checked by automated tests (`test/assistant.test.ts`, with a stand-in for the AI service) and, for the built-in help,
  in a browser on the demo data. **AI answers have not been tried against a real AI service**, and how well a real
  service words answers and drafts rules is not known until that is done.

### Pay rate rules: the scripting function (Time Register)

Under Settings, Time Register, **Pay rate rules**: the client's own rules for which hours go to which hour category,
each written as two short formulas: how many minutes of the day, and when. The example it was built for, "Rate 5 is all
the hours worked in the day over the standard hours, unless the employee was absent without permission on the previous
working day":

    How many:  max(0, worked - standard)
    When:      not prev.absentNoPermission

- A rule either **moves** hours the day already has (from overtime first, or from the kind of time you choose), so the
  day's total never changes, or **adds** hours on top, as an allowance.
- Rules are worked out for each day, from the top of the list, from each rule's own start date, before any period
  overtime. A rule asks for minutes and gets what is there: a later rule gets what an earlier one left.
- A formula can read the day as the timesheet worked it out (`worked`, `standard`, `normal`, `overtime`, `late`,
  `absent`, `dayOfWeek`, `isHoliday`, `shift` and so on), the same for `prev.` (the previous day the person was due to
  work) and `yesterday.` (the calendar day before), and `note("CODE")` and `added("CODE")` for notes and hours added by
  hand. Times are minutes: `8h`, `30m`, `8:30`.
- **Permission**: a note type can be ticked "Permission to be away". A day is `absentNoPermission` when the person was
  absent with no such note and no hours added by hand. Recorded leave is not an absence.
- **Safety**: a formula only calculates. It is parsed and worked out by the application's own small interpreter
  (`src/payscript.ts`); nothing is ever handed to the JavaScript engine to run, and it cannot read or change anything,
  loop, or use a name outside the list. A mistake is explained in words ("standrd is not known. Did you mean standard?").
- **Try the rules on a day** shows what the formulas saw, what each rule did and the day's hours before and after, for
  a rule not yet saved too. Nothing is changed.
- The assistant drafts a rule from a description where AI answers are on. The draft is checked by the same parser,
  shown with anything that is wrong, and saved only when an administrator saves it on this card.
- Every change to the rules is in the audit trail with the formulas. Totals by category, the payroll files and job
  costing all use the rules.

Changing or removing a rule changes the totals of every day from its start date that is worked out afresh, including
periods already paid. Give a new rule a start date at the beginning of a pay period, and rest an old rule by unticking
it only once its last period is paid. The rules are not legal advice: check them against your agreements.

- Checked by automated tests (`test/payscript.test.ts`) and in a browser on the demo data. **Not yet tried on a live
  site or checked against a real payroll run.** Try every rule on real days before relying on it for payroll.

## Not built yet
TLS (use a TLS proxy), PostgreSQL, IP allow-listing, mandatory 2FA enforcement (flag only audits it),
T&A, reports, anti-passback, vendor drivers.

## Each client's own key and own encrypted backup (v0.114.0)

Until now every protected value in the database was sealed with one key, made from `ACCESSCTL_SECRET_KEY`. From this version **every client has a key of its own**:

- The first time a client stores a protected value (an identity or passport number, date of birth, address, card number, a terminal's password, a two-factor secret, a mail or AI password) a random 256-bit key is made for that client. It is kept in the table `tenant_key`, itself sealed with the installation's secret.
- That client's values are sealed with its key (AES-256-GCM). The value names its client and is bound to it, so a value copied into another client's row does not open there.
- An existing installation is moved over by itself at the first start (`Moved N protected value(s) to their client's own key.`). Nothing has to be done, and the secret key stays the same.
- `ACCESSCTL_SECRET_KEY` still opens everything, because it opens the client keys. Keep it as carefully as before. What changes is that one client's data and backups can be handed over, put back or made unreadable without touching any other client.

**A backup of one client.** Beside the backup of the whole database (see Backups), the server writes one encrypted file per client each day:

| Setting | Meaning |
|---|---|
| `ACCESSCTL_EXPORT_DIR` | The folder. Default: `client-backups` beside a SQLite database. With PostgreSQL it must be set; with two copies of the server (redundancy) use a folder both can reach. `off` keeps none. |
| `ACCESSCTL_EXPORT_KEEP` | How many to keep per client (default 14). |

The files are `<folder>/<client>/<client>-YYYYMMDD-HHMMSS.tr1b`. A file holds everything of that client (people, methods, terminals, events, schedules, visitors, shifts, settings, user accounts, maps, audit trail), gzipped and encrypted with the client's key. Its readable header says only whose backup it is, when it was made, by which version and how many rows it holds, and carries the client's key sealed with the installation's secret. So a file opens with the installation's secret and nothing less; a changed file is refused.

On the supplier's **Clients & licences** screen the card **Client keys and backups** shows each client's key date and backups. A platform owner or administrator makes one at once with **Back up now**; a platform owner downloads a file, or uses **Put back** to return one client to the state of a backup:

- only that client's rows are replaced, in one transaction; other clients are untouched;
- a backup of the present state is made first;
- the audit trail is never taken back: what is on record stays, and the putting back is recorded in it;
- changes waiting to go to terminals, emails waiting to be sent and sign-in sessions of that client are dropped; run a full sync of that client's terminals afterwards;
- the server then stops with exit code 75 and must start again, because much is held in memory. The start files do this by themselves; under redundancy the standby takes over; under systemd or a container, set it to restart.

The health screen warns when a client has no backup in two days, and when no folder is set.

Not in this version: wrapping the client keys with AWS KMS instead of the server's secret, a key the client holds itself, destroying a client's key when it leaves, loading a backup file from another server through the screen, and a database of its own per client (planned for Enterprise).

## When an event arrived, beside when it happened (v0.114.1)

Every event now keeps two times: `time`, when the terminal recorded it, and `receivedAt`, when the server received it. The server sets `receivedAt` itself. Reports and timesheets go on by `time`, so a batch that arrives late or out of order still lands where it belongs, and a repeat of an event is ignored and keeps its first arrival time.

- On the Events screen an event that arrived more than five minutes after it happened shows "arrived … late".
- `GET /api/events` takes `receivedFrom` and `receivedTo`, to ask what arrived in a period, and returns `receivedAt` on each event.
- Events stored before this version have no arrival time: they show no mark and are left out when you filter by arrival.

## The licence levels redefined, with twelve new modules (v0.115.0)

On 21 December 2026 the contents of the levels were set again from the feature matrix. Parts that were in every level, or inside a larger module, became modules of their own so that a level can go without them.

| New module | What it holds | Was |
|---|---|---|
| `accessplus` | Access profiles, locations, the access chart, profile roster, cloning a group, the Access dashboard | part of Access control |
| `leave` | Planned suspension periods on a person | part of Automatic suspension |
| `timeformat` | Time shown as minutes, hours and minutes, or decimals | part of Time Register |
| `rolelimits` | A user type limited to sites or areas | part of User types |
| `masterfile`, `audit`, `ownaccess`, `filenames`, `extension`, `eventsdash`, `structure`, `repwriter` | People details report; audit trail; "users cannot change their own access rights"; file naming; extension number; Events dashboard; reporting structure and Print by; report writer | in every level |

What each level holds now:

- **Basic**: access groups and schedules, Time Register, PDF reports, CSV import, single sign-on, user types with rights. None of the twelve new modules. **Hosted only**: no licence key is made or accepted for Basic.
- **Standard**: adds profiles and locations, email alerts, scheduled reports, logo, anti-passback and its reports, roll call, Shift Register, In/Out board, self-enrolment, planned suspension periods, and the eight parts Basic goes without except the report writer. **No longer in Standard: opening a door from the screen, and ID cards.**
- **Enterprise**: everything.
- **Time Register Business / Business Plus**: as before, plus the report writer and the parts Basic goes without. No single sign-on.

**Existing installations.** The new contents apply to every client on a fixed level at the first start, also where the supplier had saved a level table of its own: that table is replaced once. The supplier can tick the table again afterwards on Clients & licences. A Global Flexible client loses nothing: what it had stays ticked. Nothing is deleted when a level goes without a module: profiles, locations, limits and settings on file stay, and come back with the module.

## Products and levels: the Platform plus add-ons (v0.116.0)

The single ladder of levels is replaced by products, each bought at its own level, in any mix. Every client has the **Platform**; **Access Register**, **Time Register** and **Shift Register** are add-ons. A level includes the levels below it in the same product.

| Product | Level | Adds |
|---|---|---|
| **Platform** | Basic | People, cards, PINs and faces, terminals and sync, dashboard, events, on-screen, CSV, Excel and PDF reports, CSV import, user accounts and user types with rights, two-factor, single sign-on, own encryption key and backup. Hosted only |
| | Standard | Audit trail, the own-access option, logo, email alerts, scheduled reports, file naming, reporting structure and Print by, people details report, extension number, Events dashboard, planned suspension periods. May run on the client's own server by licence key |
| | Enterprise | Report writer, site agents, API keys, webhooks, AI connection, regions, user types limited to sites or areas, messaging contacts, deleted people kept on record, automatic suspension |
| | Global Enterprise | As Enterprise in the application; the dedicated database server is planned |
| **Access Register** | Basic | Access groups and schedules, access end dates |
| | Standard | Locations, profiles, access chart, profile roster, Access dashboard, anti-passback and its reports, self-enrolment, roll call, In/Out board |
| | Enterprise | Door open from the screen, ID cards, visitors and contractors, WhatsApp and Telegram notices, meetings, e-map and alarm panel, occupancy limits, certificates and permits, block list |
| **Time Register** | Basic | Clocking, shifts and pay rules, timesheets, hotlist, corrections, overtime, approval, the standard payroll export, reports, WFM dashboard |
| | Standard | Time format, authorisation in levels, pay groups and periods, hour categories, rules for one person, notes and rating, shift recognition, virtual clockings, clocking colours, payroll file formats, job costing, pay rate rules |
| **Shift Register** | Standard | The roster and employee self-service |

- **Setting a licence.** On Clients & licences the supplier chooses a level for the Platform and for each add-on (or "Not included"). The API takes `licence: { products: { platform: 'standard', access: 'enterprise', time: 'basic' }, ... }`.
- **Licence keys** for a client's own server: `node scripts/licence-key.ts sign --private licence-private.pem --customer "Acme" --platform standard --access enterprise --time basic`. No key is made for Platform Basic.
- **Time Register without Access Register** puts every active person on every terminal, as the Time Register Business levels did.
- **Time Register Basic** can open the lists of the Standard parts but cannot add to them or make their payroll files. Break times of day are part of a shift's own form and are not held back.
- **The old level names** (Basic, Standard, Enterprise, Time Register Business, Business Plus, Global Flexible) still work in the API and in existing licence keys, and mean what they meant in v0.115. They are no longer offered on screen. Global Flexible is not offered any more.
- Not scoped yet, so not offered: Time Register Enterprise, Shift Register Basic and Enterprise, Device Register.

