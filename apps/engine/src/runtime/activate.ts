import { acquiredWriter } from '@rawdesk/command-runtime/activation';
import type { ActivationPort } from '@rawdesk/command-runtime/update-ports';
import type { CompanyAddress, WriterIdentity } from '@rawdesk/contracts/update';
import { readExecution } from '@rawdesk/sqlite-store/writer-epoch';

// The registry addresses a specific engine launch, not the current version symlink.
// The supervisor can therefore contact both private endpoints during the handoff.
export function createActivationPort(routes: {
  handoffSource(writer: WriterIdentity): Pick<ActivationPort, 'handoff'>;
  endpoint(writer: WriterIdentity): Pick<ActivationPort, 'acquire' | 'activate'>;
  databasePath(company: CompanyAddress): string;
}): ActivationPort {
  return {
    handoff: request => routes.handoffSource(request.previousWriter).handoff(request),
    acquire: ticket => routes.endpoint(acquiredWriter(ticket)).acquire(ticket),
    activate: selection => routes.endpoint(selection.writer).activate(selection),
    async readExecution(company, updateId) { return readExecution({ company, path: routes.databasePath(company) }, updateId); },
  };
}
