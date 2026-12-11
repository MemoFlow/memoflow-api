import {
  BadGatewayException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CONNECTOR_CONNECTION_REPOSITORY } from '../../domain/connectors/connector-connection.repository';
import type { ConnectorConnectionRepository } from '../../domain/connectors/connector-connection.repository';
import {
  CONNECTOR_TOOL_GATEWAY,
  ConnectorToolUpstreamError,
} from '../../domain/connectors/connector-tool-gateway.port';
import type {
  ConnectorToolGateway,
  ConnectorToolSchema,
} from '../../domain/connectors/connector-tool-gateway.port';
import { JobStatus } from '../../domain/context/planning-job';
import { PLANNING_JOB_REPOSITORY } from '../../domain/context/planning-job.repository';
import type { PlanningJobRepository } from '../../domain/context/planning-job.repository';
import { activeJobConnections } from './job-tool-access';

/**
 * Lists the read-only connector tools the context engine may call for a
 * `gathering` job: the tools of each of the job's requested connectors that
 * the job owner has an active connection for.
 */
@Injectable()
export class ListJobToolsUseCase {
  private readonly logger = new Logger(ListJobToolsUseCase.name);

  constructor(
    @Inject(PLANNING_JOB_REPOSITORY)
    private readonly jobs: PlanningJobRepository,
    @Inject(CONNECTOR_CONNECTION_REPOSITORY)
    private readonly connections: ConnectorConnectionRepository,
    @Inject(CONNECTOR_TOOL_GATEWAY)
    private readonly toolGateway: ConnectorToolGateway,
  ) {}

  async execute(jobId: string): Promise<ConnectorToolSchema[]> {
    const job = await this.jobs.findById(jobId);
    if (!job) throw new NotFoundException(`Planning job ${jobId} not found`);
    if (job.status !== JobStatus.Gathering) {
      throw new ConflictException('The job is no longer gathering context');
    }

    const active = await activeJobConnections(this.connections, job);
    const tools: ConnectorToolSchema[] = [];
    for (const provider of active.keys()) {
      try {
        tools.push(...(await this.toolGateway.listTools(provider)));
      } catch (err) {
        this.logger.error(
          `Listing ${provider} tools failed: ${err instanceof Error ? err.name : 'non-Error'}`,
        );
        if (!(err instanceof ConnectorToolUpstreamError)) throw err;
        throw new BadGatewayException(
          `Could not list ${provider} tools from the provider`,
        );
      }
    }
    return tools;
  }
}
