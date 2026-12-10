import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import { checkSessionWrite } from '@rawdesk/command-runtime/session-caller';
import { serveWorldWriter } from '@rawdesk/sqlite-store/writer';

const handlers = organizationHandlers();
serveWorldWriter(method => handlers[method as keyof typeof handlers], checkSessionWrite);
