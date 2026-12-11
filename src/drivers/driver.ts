import type { AccessEvent, AccessGroup, Capabilities, Device, DeviceInfo, DeviceUser, DeviceUserSummary, Schedule } from '../types.ts';

/** The single contract every vendor implements. */
export interface DeviceDriver {
  readonly vendor: string;
  capabilities(): Capabilities;

  connect(device: Device): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
  info(): Promise<DeviceInfo>;

  /** Create or update a user. May report things an operator should know even though the push succeeded (e.g. a credential the terminal would not take). */
  upsertUser(user: DeviceUser): Promise<void | { warnings?: string[] }>;
  deleteUser(userId: string): Promise<void>;
  listUserIds(): Promise<string[]>;
  /** Set the terminal's time zone (IANA name) and its clock to the current time. Optional. */
  setClock?(timeZone: string): Promise<void>;
  /** Put the terminal into face-enrolment mode for a user who is already on it: the person then looks at the terminal. Optional. */
  captureFace?(userId: string): Promise<void>;
  /** Ids of the face photos the terminal holds for a user (used to see when an enrolment has completed). Optional. */
  listFaceIds?(userId: string): Promise<string[]>;
  /** Like listUserIds but with whatever the terminal knows about each user. Optional: the core falls back to ids only. */
  listUsers?(): Promise<DeviceUserSummary[]>;

  /** Only called when capabilities().schedules / accessGroups is true. */
  pushSchedules?(schedules: Schedule[]): Promise<void>;
  pushAccessGroups?(groups: AccessGroup[]): Promise<void>;

  openDoor?(doorNo: number, seconds?: number): Promise<void>;

  /** Real-time events. Returns an unsubscribe function. */
  onEvent(cb: (e: AccessEvent) => void): () => void;
  /** Historic log pull (for gap-filling after an outage). */
  pullLogs?(since: string): Promise<AccessEvent[]>;
}

export type DriverFactory = () => DeviceDriver;

/** Registry: vendor id -> factory. Adding a vendor = register one factory. */
export class DriverRegistry {
  private factories = new Map<string, DriverFactory>();
  register(vendor: string, f: DriverFactory) { this.factories.set(vendor, f); }
  create(vendor: string): DeviceDriver {
    const f = this.factories.get(vendor);
    if (!f) throw new Error(`No driver registered for vendor "${vendor}"`);
    return f();
  }
  vendors() { return [...this.factories.keys()]; }
}
