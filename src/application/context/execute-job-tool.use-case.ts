import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CONTEXT_TOOL_EXECUTED_EVENT } from '../../domain/audit/audit-events';
import type { ContextToolExecutedEventPayload } from '../../domain/audit/audit-events';
import { CONNECTOR_CONNECTION_REPOSITORY } from '../../domain/connectors/connector-connection.repository';
import type { ConnectorConnectionRepository } from '../../domain/connectors/connector-connection.repository';
import { ConnectorProvider } from '../../domain/connectors/connector-provider';
import {
  CONNECTOR_TOOL_GATEWAY,
  ConnectorToolNotAllowedError,
  ConnectorToolTimeoutError,
  ConnectorToolUpstreamError,
} from '../../domain/connectors/connector-tool-gateway.port';
import type {
  ConnectorToolGateway,
  ConnectorToolResult,
} from '../../domain/connectors/connector-tool-gateway.port';
import { isReadOnlyConnectorTool } from '../../domain/connectors/connector-tool-policy';
import { JobStatus } from '../../domain/context/planning-job';
import { PLANNING_JOB_REPOSITORY } from '../../domain/context/planning-job.repository';
import type { PlanningJobRepository } from '../../domain/context/planning-job.repository';
import { activeJobConnections, connectorNotAvailable } from './job-tool-access';
import { CE_TOOL_CALL_MAX_PER_JOB } from './tool-call-max-per-job.token';

export interface ExecuteJobToolInput {
  jobId: string;
  provider: ConnectorProvider;
  tool: string;
  arguments: Record<string, unknown>;
}

/**
 * Runs one read-only connector tool for the context engine, on behalf of a
 * `gathering` job. Checks, in order: job exists (404), still gathering
 * (409), provider requested by the job and actively connected by its owner
 * (403), tool allowed by the read-only policy (403), per-job budget (429).
 * Provider failures map to 502 and a gateway-side policy rejection to 403
 * (both refund the budget unit); timeouts map to 504 and unexpected errors to
 * 500 (neither refunds — the provider may have executed). Every call that
 * reaches the gateway is audited (ids and names only — never arguments or
 * output).
 */
@Injectable()
export class ExecuteJobToolUseCase {
  private readonly logger = new Logger(ExecuteJobToolUseCase.name);

  constructor(
    @Inject(PLANNING_JOB_REPOSITORY)
    private readonly jobs: PlanningJobRepository,
    @Inject(CONNECTOR_CONNECTION_REPOSITORY)
    private readonly connections: ConnectorConnectionRepository,
    @Inject(CONNECTOR_TOOL_GATEWAY)
    private readonly toolGateway: ConnectorToolGateway,
    private readonly eventEmitter: EventEmitter2,
    @Inject(CE_TOOL_CALL_MAX_PER_JOB)
    private readonly maxCallsPerJob: number,
  ) {}

  async execute(input: ExecuteJobToolInput): Promise<ConnectorToolResult> {
    const job = await this.jobs.findById(input.jobId);
    if (!job) {
      throw new NotFoundException(`Planning job ${input.jobId} not found`);
    }
    if (job.status !== JobStatus.Gathering) {
      throw new ConflictException('The job is no longer gathering context');
    }

    const active = await activeJobConnections(this.connections, job);
    const composioAccountId = active.get(input.provider);
    if (!composioAccountId) throw connectorNotAvailable(input.provider);

    // Checked before the budget so a rejected tool never burns a call.
    if (
      !isReadOnlyConnectorTool({ provider: input.provider, slug: input.tool })
    ) {
      throw new ForbiddenException(
        `Tool "${input.tool}" is not allowed for ${input.provider}`,
      );
    }

    const counted = await this.jobs.incrementToolCalls(
      input.jobId,
      this.maxCallsPerJob,
    );
    if (!counted) {
      // Atomic increment lost: either the job left `gathering` meanwhile or
      // the budget is spent. Re-read to tell them apart.
      const current = await this.jobs.findById(input.jobId);
      if (!current || current.status !== JobStatus.Gathering) {
        throw new ConflictException('The job is no longer gathering context');
      }
      throw new HttpException(
        `Tool call budget of ${this.maxCallsPerJob} for this job is used up`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    try {
      const result = await this.toolGateway.executeTool({
        userId: job.userId,
        composioAccountId,
        tool: input.tool,
        arguments: input.arguments,
      });
      this.audit(
        job.id,
        job.userId,
        input,
        result.successful ? 'ok' : 'tool_error',
      );
      return result;
    } catch (err) {
      if (err instanceof ConnectorToolNotAllowedError) {
        // Rejected before reaching the provider: give the unit back.
        await this.refund(input.jobId);
        this.audit(job.id, job.userId, input, 'not_allowed');
        throw new ForbiddenException(
          `Tool "${input.tool}" is not allowed for ${input.provider}`,
        );
      }
      if (err instanceof ConnectorToolTimeoutError) {
        this.audit(job.id, job.userId, input, 'timeout');
        throw new GatewayTimeoutException('The connector tool call timed out');
      }
      // Never log arguments, output or the raw message (providers may echo
      // arguments): tool name and error class only.
      this.logger.error(
        `Tool ${input.tool} failed: ${err instanceof Error ? err.name : 'non-Error'}`,
      );
      if (!(err instanceof ConnectorToolUpstreamError)) {
        this.audit(job.id, job.userId, input, 'internal_error');
        throw err;
      }
      // The provider call failed (not a timeout, where it may have run):
      // refund the budget unit.
      await this.refund(input.jobId);
      this.audit(job.id, job.userId, input, 'upstream_error');
      throw new BadGatewayException('The connector provider failed the call');
    }
  }

  private async refund(jobId: string): Promise<void> {
    try {
      await this.jobs.refundToolCall(jobId);
    } catch (err) {
      this.logger.warn(
        `Tool-call refund failed for job ${jobId}: ${err instanceof Error ? err.name : 'non-Error'}`,
      );
    }
  }

  private audit(
    jobId: string,
    targetUserId: string,
    input: ExecuteJobToolInput,
    outcome: string,
  ): void {
    const payload: ContextToolExecutedEventPayload = {
      jobId,
      targetUserId,
      provider: input.provider,
      tool: input.tool,
      outcome,
    };
    this.eventEmitter.emit(CONTEXT_TOOL_EXECUTED_EVENT, payload);
  }
}
