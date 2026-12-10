import type { AccessEvent, AccessGroup, Capabilities, Device, DeviceInfo, DeviceUser, Schedule } from '../types.ts';

/** The single contract every vendor implements. */
export interface DeviceDriver {
  readonly vendor: string;
  capabilities(): Capabilities;

  connect(device: Device): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
  info(): Promise<DeviceInfo>;

  upsertUser(user: DeviceUser): Promise<void>;
  deleteUser(userId: string): Promise<void>;
  listUserIds(): Promise<string[]>;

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
