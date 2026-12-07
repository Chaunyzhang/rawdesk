import { workerData } from 'node:worker_threads';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import { checkSessionWrite } from '@rawdesk/command-runtime/session-caller';
import type { WorldPreset } from '@rawdesk/organization/preset';
import { serveWorldWriter } from '@rawdesk/sqlite-store/writer';

const { preset } = workerData as { preset: WorldPreset };
const handlers = organizationHandlers(preset);
serveWorldWriter(method => handlers[method as keyof typeof handlers], checkSessionWrite);
