import type { Capabilities, Device } from '../types.ts';

/** The only driver methods a cloud core may ask a site agent to run. The agent enforces this too. */
export const ALLOWED_METHODS = [
  'connect', 'info', 'upsertUser', 'deleteUser', 'listUserIds', 'listUsers', 'captureFace', 'listFaceIds', 'setClock',
  'pushSchedules', 'pushAccessGroups', 'openDoor', 'pullLogs',
] as const;
export type AgentMethod = typeof ALLOWED_METHODS[number];

export interface Command { id: string; device: Device; method: AgentMethod; args: unknown[] }
export interface CommandResult { id: string; ok: boolean; value?: unknown; error?: string }
export interface Hello { capabilities: Record<string, Capabilities> } // vendor -> capabilities
