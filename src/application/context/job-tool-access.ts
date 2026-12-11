import { ForbiddenException } from '@nestjs/common';
import { ConnectorConnectionRepository } from '../../domain/connectors/connector-connection.repository';
import { ConnectorProvider } from '../../domain/connectors/connector-provider';
import { PlanningJob } from '../../domain/context/planning-job';

/**
 * The job's requested connectors that are supported providers AND have an
 * active connection (with a Composio account id) for the job's own user.
 * Shared by the list and execute tool use-cases so both apply one rule.
 */
export async function activeJobConnections(
  repo: ConnectorConnectionRepository,
  job: PlanningJob,
): Promise<Map<ConnectorProvider, string>> {
  const active = await repo.findActiveByUser(job.userId);
  const result = new Map<ConnectorProvider, string>();
  for (const requested of job.connectors) {
    const row = active.find((c) => (c.provider as string) === requested);
    if (row && row.composioAccountId) {
      result.set(row.provider, row.composioAccountId);
    }
  }
  return result;
}

export function connectorNotAvailable(provider: string): ForbiddenException {
  return new ForbiddenException(
    `Connector "${provider}" is not an active connector of this job`,
  );
}
