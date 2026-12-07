import { workerData } from 'node:worker_threads';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import { checkSessionWrite } from '@rawdesk/command-runtime/session-caller';
import type { WorldPreset, PresetRole } from '@rawdesk/organization/preset';
import { serveWorldWriter } from '@rawdesk/sqlite-store/writer';

const { preset, definitions } = workerData as { preset: WorldPreset; definitions: PresetRole[] };
const handlers = organizationHandlers(preset, definitions);
serveWorldWriter(method => handlers[method as keyof typeof handlers], checkSessionWrite);
