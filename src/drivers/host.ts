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
}

export class LocalDriverHost implements DriverHost {
  private cache = new Map<string, DeviceDriver>();
  private registry: DriverRegistry;
  constructor(registry: DriverRegistry) { this.registry = registry; }
  async driverFor(device: Device): Promise<DeviceDriver> {
    let d = this.cache.get(device.id);
    if (!d) { d = this.registry.create(device.vendor); this.cache.set(device.id, d); }
    if (!d.isConnected()) await d.connect(device);
    return d;
  }
}
