import { workerData } from 'node:worker_threads';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import { checkSessionWrite } from '@rawdesk/command-runtime/session-caller';
import type { CompanyPreset, PresetRole } from '@rawdesk/organization/preset';
import { serveCompanyWriter } from '@rawdesk/sqlite-store/writer';

const { preset, definitions } = workerData as { preset: CompanyPreset; definitions: PresetRole[] };
const handlers = organizationHandlers(preset, definitions);
serveCompanyWriter(method => handlers[method as keyof typeof handlers], checkSessionWrite);
