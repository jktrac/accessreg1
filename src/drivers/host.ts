import type { Device } from '../types.ts';
import { DriverRegistry, type DeviceDriver } from './driver.ts';

/**
 * Where drivers physically run. The sync engine only talks to a DriverHost.
 *
 *  - LocalDriverHost : drivers in-process (on-premises install, or the site agent itself).
 *  - RemoteAgentHost : (SaaS) proxies calls over an outbound-initiated, authenticated
 *                      WebSocket from a site agent on the customer LAN. Not built yet.
 */
export interface DriverHost {
  driverFor(device: Device): Promise<DeviceDriver>;
  /** Drop any open connection to a device (its address or password changed, or it was deleted). */
  forget?(device: Device): void;
}

export class LocalDriverHost implements DriverHost {
  private cache = new Map<string, DeviceDriver>();
  private registry: DriverRegistry;
  constructor(registry: DriverRegistry) { this.registry = registry; }
  async driverFor(device: Device): Promise<DeviceDriver> {
    const key = `${device.tenantId}/${device.id}`; // per tenant: two tenants may use the same device id and must never share a connection
    let d = this.cache.get(key);
    if (!d) { d = this.registry.create(device.vendor); this.cache.set(key, d); }
    if (!d.isConnected()) await d.connect(device);
    return d;
  }
  forget(device: Device) {
    const key = `${device.tenantId}/${device.id}`, d = this.cache.get(key);
    this.cache.delete(key);
    d?.disconnect().catch(() => {});
  }
}
