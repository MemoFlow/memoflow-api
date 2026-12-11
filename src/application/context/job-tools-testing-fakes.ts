import { ConnectorConnection } from '../../domain/connectors/connector-connection.entity';
import { ConnectorConnectionRepository } from '../../domain/connectors/connector-connection.repository';
import { ConnectorProvider } from '../../domain/connectors/connector-provider';
import { ConnectorStatus } from '../../domain/connectors/connector-status';
import {
  ConnectorToolGateway,
  ConnectorToolResult,
  ConnectorToolSchema,
  ExecuteConnectorToolInput,
} from '../../domain/connectors/connector-tool-gateway.port';
import { JobStatus, PlanningJob } from '../../domain/context/planning-job';
import { PlanningJobRepository } from '../../domain/context/planning-job.repository';

export function makeGatheringJob(
  overrides: Partial<PlanningJob> = {},
): PlanningJob {
  return new PlanningJob({
    id: 'job-1',
    userId: 'user-1',
    documentId: null,
    sectionId: null,
    status: JobStatus.Gathering,
    prompt: 'p',
    connectors: ['github'],
    result: null,
    errorCode: null,
    errorMessage: null,
    createdAt: new Date(),
    startedAt: new Date(),
    finishedAt: null,
    ...overrides,
  });
}

export function makeConnection(
  provider: ConnectorProvider,
  overrides: Partial<ConnectorConnection> = {},
): ConnectorConnection {
  return new ConnectorConnection({
    id: `conn-${provider}`,
    userId: 'user-1',
    provider,
    composioAccountId: `ca_${provider}`,
    status: ConnectorStatus.Active,
    connectedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  });
}

/** Only `findById` and `incrementToolCalls` are real (budget enforced). */
export class FakeJobRepository {
  constructor(
    public job: PlanningJob | null,
    /** When set, `findById` after a lost increment sees this job instead. */
    public afterLostIncrement: PlanningJob | null | undefined = undefined,
  ) {}
  incrementCalls = 0;
  private lost = false;

  findById(): Promise<PlanningJob | null> {
    if (this.lost && this.afterLostIncrement !== undefined) {
      return Promise.resolve(this.afterLostIncrement);
    }
    return Promise.resolve(this.job);
  }

  incrementToolCalls(_id: string, max: number): Promise<PlanningJob | null> {
    this.incrementCalls += 1;
    const j = this.job;
    if (!j || j.status !== JobStatus.Gathering || j.toolCalls >= max) {
      this.lost = true;
      return Promise.resolve(null);
    }
    j.toolCalls += 1;
    return Promise.resolve(j);
  }

  refundCalls = 0;
  refundToolCall(): Promise<PlanningJob | null> {
    this.refundCalls += 1;
    if (this.job && this.job.toolCalls > 0) this.job.toolCalls -= 1;
    return Promise.resolve(this.job);
  }

  asRepo(): PlanningJobRepository {
    return this as unknown as PlanningJobRepository;
  }
}

export class FakeConnectionRepository {
  constructor(public active: ConnectorConnection[]) {}
  findActiveByUser(): Promise<ConnectorConnection[]> {
    return Promise.resolve(this.active);
  }
  asRepo(): ConnectorConnectionRepository {
    return this as unknown as ConnectorConnectionRepository;
  }
}

export class FakeToolGateway implements ConnectorToolGateway {
  listCalls: ConnectorProvider[] = [];
  executeCalls: ExecuteConnectorToolInput[] = [];
  tools: ConnectorToolSchema[] = [];
  listError: Error | null = null;
  executeError: Error | null = null;
  result: ConnectorToolResult = {
    successful: true,
    data: '{}',
    truncated: false,
  };

  listTools(provider: ConnectorProvider): Promise<ConnectorToolSchema[]> {
    this.listCalls.push(provider);
    if (this.listError) return Promise.reject(this.listError);
    return Promise.resolve(this.tools.filter((t) => t.provider === provider));
  }

  executeTool(input: ExecuteConnectorToolInput): Promise<ConnectorToolResult> {
    this.executeCalls.push(input);
    if (this.executeError) return Promise.reject(this.executeError);
    return Promise.resolve(this.result);
  }
}
