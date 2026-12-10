import { DriverRegistry } from './drivers/driver.ts';
import { SimulatorDriver } from './drivers/simulator.ts';
import { SiteAgent } from './agent/agent.ts';

// Runs at the customer site, next to the terminals. Only makes outbound HTTPS calls.
const cloudUrl = process.env.ACCESSCTL_CLOUD_URL ?? '';
const key = process.env.ACCESSCTL_AGENT_KEY ?? '';
if (!cloudUrl || !key) { console.error('Set ACCESSCTL_CLOUD_URL and ACCESSCTL_AGENT_KEY'); process.exit(1); }
const host = new URL(cloudUrl);
if (host.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(host.hostname) && process.env.ACCESSCTL_ALLOW_INSECURE !== '1') {
  console.error('Refusing to send the agent key over plain HTTP. Use https:// (or set ACCESSCTL_ALLOW_INSECURE=1 on a trusted network).'); process.exit(1);
}

const registry = new DriverRegistry();
registry.register('simulator', () => new SimulatorDriver()); // real vendor drivers register here as they are built

const agent = new SiteAgent({ cloudUrl, key, registry, log: m => console.log(new Date().toISOString(), m) });
console.log('accessctl site agent started, cloud:', host.origin);
process.on('SIGINT', () => agent.stop()); process.on('SIGTERM', () => agent.stop());
await agent.run();
