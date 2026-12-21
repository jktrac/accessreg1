// Vendor-neutral domain model. The core never imports a vendor SDK.

export type CredentialType = 'card' | 'pin' | 'fingerprint' | 'face' | 'iris' | 'mobile' | 'qr';
export type PersonKind = 'employee' | 'contractor' | 'visitor';
/** 'blacklist' is the block list: no access, and an attempt raises an alarm. 'deleted' is a person removed but kept on record (their history stays readable). */
export type PersonStatus = 'active' | 'suspended' | 'inactive' | 'blacklist' | 'deleted';

export interface Person {
  id: string;
  tenantId: string;
  employeeNo?: string;
  kind: PersonKind;
  firstName: string;
  lastName: string;
  status: PersonStatus;
  activeFrom?: string; // ISO
  expiresAt?: string; // ISO
  /** Every access group this person has: those given by hand plus those of their access profile. This is what terminals and reports go by. */
  accessGroupIds: string[];
  /** The groups given by hand. Absent on a person who never had a profile: then `accessGroupIds` is exactly that. */
  ownGroupIds?: string[];
  /** The access profile (a named set of access groups) in force now. */
  profileId?: string;
  /** Dated changes of profile, for shift work: from each date the person has that profile (null: none) until the next entry. Dates are the site's own. */
  profileRoster?: { id: string; from: string; profileId: string | null; time?: string; src?: string; wk?: string }[];
  /** The roster entry last put into force, so a profile set by hand afterwards is not undone. */
  rosterApplied?: string;
  antiPassback?: boolean;
  /** This person is left out of anti-passback: their swipes are never reported as breaches. */
  apbExempt?: boolean;
  email?: string;
  phone?: string;
  company?: string;
  /** Visitors/contractors: only a keyed hash (for blacklist matching) and the last 4 characters are kept, never the full ID number. */
  idHash?: string;
  idLast4?: string;
  /** Certificates, medicals, inductions, permits and licences this person holds, each with the day it runs out (compliance.ts). */
  permits?: { type: string; expiresAt: string; ref?: string; issuedAt?: string }[];
  /** Set once the expiry sweep has re-pushed this person after their expiry date passed. */
  expiryHandled?: boolean;
  /** Time Register link (spec: 'Time & Attendance Link Y/N') and the shift this person is rostered on. */
  tna?: boolean;
  shiftId?: string;
  // ---- masterfile details (all optional). idNumber, passportNumber, dateOfBirth and address are encrypted at rest.
  /** Numbered user ID, assigned automatically per kind (see people settings) or typed in. Unique. */
  userNo?: string;
  title?: string;
  knownAs?: string;
  idNumber?: string;
  passportNumber?: string;
  nationality?: string;
  gender?: 'M' | 'F' | 'Other';
  dateOfBirth?: string; // YYYY-MM-DD
  address?: string;
  notes?: string;
  branch?: string;
  department?: string;
  costCentre?: string;
  /** Where the person sits in the reporting structure, beyond company, branch and department (structure.ts). */
  region?: string; division?: string; workGroup?: string; /** The name of the person's supervisor. */ supervisor?: string;
  /** Telephone extension at work, shown on the IN/OUT Board. */ extension?: string;
  /** Terminals this person is on for now because of a meeting room booking, whatever their access groups say. Kept by the meeting room service alone. */
  meetingDevices?: string[];
  position?: string;
  occupation?: string;
  /** Employment category for rostering: permanent, permanent_pt, part_time, casual or seasonal. */ empCategory?: string;
  skills?: string[];
  payRate?: number;
  mealCode?: string;
  /** Has agreed to be sent WhatsApp notices on their mobile number (WhatsApp requires the person's consent). */
  whatsappOptIn?: boolean;
  /** Telegram: the chat this person opened with the bot (they must start it themselves), and the name Telegram gave for them. */
  telegramChatId?: string; telegramName?: string; telegramLinkedAt?: string;
  // ---- block list, and deletion that keeps the record
  blockedAt?: string; blockedBy?: string; blockReason?: string;
  /** Deleted but kept on record: off every terminal, cards and PIN withdrawn. */
  deletedAt?: string; deletedBy?: string; statusBeforeDelete?: PersonStatus;
  /** Face, fingerprint and iris data are kept until this moment, then removed for good. */
  bioUntil?: string; bioPurgedAt?: string;
  // ---- automatic and planned suspension (lifecycle.ts)
  /** Planned periods, such as leave: suspended from the first day to the last. Dates are the site's own, YYYY-MM-DD. */
  suspensions?: { id: string; from: string; to: string; reason?: string }[];
  /** Set while the system itself has suspended this person, so it knows what it may undo. */
  autoSuspended?: { kind: 'inactive' | 'leave'; at: string; periodId?: string };
  /** "No activity" is counted from here when there is no later transaction: first seen, or last put back in use. */
  activeBase?: string;
  /** Left out of automatic suspension for no activity (their methods too). */
  neverAutoSuspend?: boolean;
  /** Messaging and social media contacts: WhatsApp, Telegram, KakaoTalk and so on (messaging.ts). */
  messaging?: { app: string; name?: string; handle: string }[];
  // ---- hosting visitors (employees and contractors only)
  /** May receive visitors: only such a person can be chosen as the host of a visit. */
  canHost?: boolean;
  /** Host ID: four digits, one host each. Reception can find the host by it. Given automatically when left empty. */
  hostPin?: string;
  /** The access group this host's visitors receive. Empty: the account's standard visitor group. */
  hostGroupId?: string;
  /** When the photo on file was saved. The photo itself is kept apart from the record (sealed), so lists stay small. */
  photoAt?: string;
  /** A lightly retouched copy of the photo for the printed ID card only (idcards.ts): the person's agreement, a copy waiting for approval, the approved one. */
  cardPhoto?: { consentAt?: string; consentBy?: string; pendingAt?: string; approvedAt?: string; approvedBy?: string };
  /** Set when a person was imported from a terminal: their photos live only on that terminal, so syncing must not remove them until the app has its own photo. */
  keepTerminalPhotos?: boolean;
  /** Devices at which a face was enrolled directly (the photo exists on that terminal only). */
  terminalFaces?: string[];
}

export interface Credential {
  id: string;
  tenantId: string;
  personId: string;
  type: CredentialType;
  /** card number / PIN hash-or-value / base64 biometric template */
  value: string;
  /** vendor/format tag for templates, e.g. "union-fir", "iso19794-2" */
  format?: string;
  validFrom?: string;
  validTo?: string;
  revokedAt?: string;
  /** Suspended automatically because it was not used (lifecycle.ts). It stays this person's, and can be put back in use. */
  suspendedAt?: string;
  /** "Not used" is counted from here when there is no later use. */
  usedBase?: string;
  /** When it last opened a door, as far as the terminals said which method was used. Kept here because card numbers are removed from old events. */
  lastUsedAt?: string;
}

export interface TimeWindow { days: number[]; start: string; end: string } // days 0=Sun, "HH:MM"
export interface Schedule { id: string; tenantId: string; name: string; windows: TimeWindow[]; /** Dates on which this one schedule is closed all day. */ holidays?: string[];
  /** On a public holiday of the account's calendar: as a normal day (default), closed all day, or the schedule's own holiday times. */ onHoliday?: 'normal' | 'closed' | 'bands';
  /** The time bands on a public holiday, when `onHoliday` is 'bands'. */ holidayWindows?: { start: string; end: string }[];
  /** Only on the copy sent to a terminal: the account's public holiday dates, this year and next. */ calendar?: string[];
}
export interface AccessGroup {
  id: string; tenantId: string; name: string; scheduleId?: string;
  /** Every area this group opens: those picked by hand plus every area under the places picked. Terminals and reports go by this. */
  areaIds: string[];
  /** Places picked at a higher level (campus, building, floor): the group opens every area under them, including areas added there later. */
  placeIds?: string[];
  /** The areas picked by hand. Absent on a group with no places: then `areaIds` is exactly that. */
  ownAreaIds?: string[];
}
/** Where things are: Corporate (the client) > campus > building > floor > area > terminal. Any level may be skipped. */
export type PlaceType = 'campus' | 'building' | 'floor';
export interface Place { id: string; name: string; type: PlaceType; /** The place it belongs to; none: directly under Corporate. */ parentId?: string }
/** A named set of access groups. A person with the profile has every group in it. */
export interface AccessProfile { id: string; name: string; groupIds: string[] }

export interface Device {
  id: string;
  tenantId: string;
  name: string;
  vendor: string; // selects the driver
  model?: string;
  host: string;
  port?: number;
  siteId?: string;
  /** Send each person's times for today to this terminal, so it enforces schedules (terminals with daily time windows only). */
  enforceSchedules?: boolean;
  areaId?: string;
  /** Which way this reader faces. Used for on-site lists, muster and attendance. 'both' readers cannot tell in from out. */
  direction?: 'in' | 'out' | 'both';
  /** IANA time zone the terminal's own clock should be on, e.g. Africa/Johannesburg. Set when an admin sets the clock; the clock is then kept in step automatically. */
  timeZone?: string;
  /** When this system last set the terminal's clock and zone. Records made before then say nothing about its zone now. */
  clockSetAt?: string;
  /** True for a reader that must not count as a clock for time & attendance (an internal door, for example). */
  excludeFromTna?: boolean;
  /** This reader takes no part in anti-passback: swipes here are not judged and do not change anyone's position. */
  excludeFromApb?: boolean;
  options?: Record<string, unknown>;
}

/** What the core pushes to a device (already resolved from person + credentials + groups). */
export interface DeviceUser {
  userId: string;
  /** The person's user number, for terminals that know people by number. */
  userNo?: string;
  name: string;
  cards: string[];
  qr?: string[];
  pin?: string;
  templates: { type: 'fingerprint' | 'face' | 'iris'; format?: string; data: string }[];
  validFrom?: string;
  validTo?: string;
  accessGroupIds: string[];
  blocked: boolean;
  /** A short line to show when this person transacts, on terminals that can (Capabilities.userMessage). */
  message?: string;
  /** For terminals that hold only daily time windows: when this person may pass today, in minutes from midnight. null: no restriction. Absent: not worked out (leave the terminal as it is). */
  dayBands?: [number, number][] | null;
  /** Leave biometric data already on the terminal alone when the core has none of its own for this person. */
  keepUnknownTemplates?: boolean;
}

/** What a terminal can tell us about a user it holds (for the clean-up check). */
export interface DeviceUserSummary { userId: string; name?: string; cards: string[] }

export interface DeviceInfo {
  firmware?: string;
  serial?: string;
  userCount?: number;
  userCapacity?: number;
  logCount?: number;
  logCapacity?: number;
  /** The terminal's wall clock relative to UTC, in minutes, where the driver can tell. */
  clockOffsetMinutes?: number;
  /** Problems the driver itself knows of (shown as needing attention). */ issues?: string[];
  /** Things worth knowing that are not problems. */ notes?: string[];
}

export type EventType =
  | 'access_granted' | 'access_denied' | 'door_opened' | 'door_forced'
  | 'door_held_open' | 'tamper' | 'power_fail' | 'duress' | 'device_online' | 'device_offline'
  /** Recorded by the server, not by a terminal: an anti-passback breach, and an area reaching its occupancy limit. */
  | 'antipassback' | 'area_full'
  /** Recorded by the server when someone on the block list uses a terminal. */
  | 'blocklist'
  /** An admin set a person's anti-passback position by hand (direction in = inside, out = outside, none = unknown). */
  | 'apb_reset';

/** Normalised event: every driver translates its own log format into this. */
export interface AccessEvent {
  tenantId?: string;
  /** When the server received the event (set by the server). `time` is when the terminal recorded it; the two differ when a terminal or site was offline. */
  receivedAt?: string;
  /** Area and direction of the reader when the event happened (snapshot, so later device changes do not rewrite history). */
  areaId?: string;
  direction?: 'in' | 'out' | 'both';
  deviceId: string;
  deviceEventId: string; // unique per device, for de-duplication
  time: string; // ISO
  type: EventType;
  userId?: string;
  credentialType?: CredentialType;
  reason?: string;
  /** What the terminal showed the person, where it can show a message (a certificate about to expire, say). */
  message?: string;
  /**
   * The number of a card that matched nobody, kept so an admin can assign that card to a person by swiping it.
   * Never sent to the screen (only its last four digits), removed once assigned, and removed anyway after 7 days.
   */
  cardNumber?: string;
  raw?: unknown;
}

export interface Capabilities {
  credentials: CredentialType[];
  maxUsers?: number;
  maxCardsPerUser: number;
  accessGroups: boolean;
  schedules: boolean;
  antiPassback: boolean;
  remoteDoorOpen: boolean;
  /** The terminal can show a short message to a person when they transact. */
  userMessage?: boolean;
  realtimeEvents: boolean;
  logPull: boolean;
  userValidity: boolean;
  /** The terminal holds a few daily time windows per person (no days of the week): how many. The core then sends each person today's times, every day. */
  dailyWindows?: number;
}
