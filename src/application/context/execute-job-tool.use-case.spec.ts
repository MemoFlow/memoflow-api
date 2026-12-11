import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CONTEXT_TOOL_EXECUTED_EVENT } from '../../domain/audit/audit-events';
import { ConnectorProvider } from '../../domain/connectors/connector-provider';
import {
  ConnectorToolNotAllowedError,
  ConnectorToolTimeoutError,
  ConnectorToolUpstreamError,
} from '../../domain/connectors/connector-tool-gateway.port';
import { JobStatus } from '../../domain/context/planning-job';
import { ExecuteJobToolUseCase } from './execute-job-tool.use-case';
import {
  FakeConnectionRepository,
  FakeJobRepository,
  FakeToolGateway,
  makeConnection,
  makeGatheringJob,
} from './job-tools-testing-fakes';

const INPUT = {
  jobId: 'job-1',
  provider: ConnectorProvider.Github,
  tool: 'GITHUB_GET_A_REPOSITORY',
  arguments: { owner: 'secret-owner' },
};

function setup(
  opts: {
    job?: ReturnType<typeof makeGatheringJob> | null;
    afterLost?: ReturnType<typeof makeGatheringJob> | null;
    connections?: ReturnType<typeof makeConnection>[];
    max?: number;
  } = {},
) {
  const gateway = new FakeToolGateway();
  const jobs = new FakeJobRepository(
    opts.job === undefined ? makeGatheringJob() : opts.job,
    opts.afterLost,
  );
  const emitted: Array<{ event: string; payload: unknown }> = [];
  const emitter = {
    emit: (event: string, payload: unknown) => {
      emitted.push({ event, payload });
      return true;
    },
  } as unknown as EventEmitter2;
  const useCase = new ExecuteJobToolUseCase(
    jobs.asRepo(),
    new FakeConnectionRepository(
      opts.connections ?? [makeConnection(ConnectorProvider.Github)],
    ).asRepo(),
    gateway,
    emitter,
    opts.max ?? 2,
  );
  return { useCase, gateway, jobs, emitted };
}

describe('ExecuteJobToolUseCase', () => {
  it('executes with the job owner and connected account, and audits without arguments', async () => {
    const { useCase, gateway, emitted } = setup();
    gateway.result = { successful: true, data: '{"a":1}', truncated: false };

    const result = await useCase.execute(INPUT);

    expect(result.data).toBe('{"a":1}');
    expect(gateway.executeCalls).toEqual([
      {
        userId: 'user-1',
        composioAccountId: 'ca_github',
        tool: 'GITHUB_GET_A_REPOSITORY',
        arguments: { owner: 'secret-owner' },
      },
    ]);
    expect(emitted).toEqual([
      {
        event: CONTEXT_TOOL_EXECUTED_EVENT,
        payload: {
          jobId: 'job-1',
          targetUserId: 'user-1',
          provider: 'github',
          tool: 'GITHUB_GET_A_REPOSITORY',
          outcome: 'ok',
        },
      },
    ]);
    expect(JSON.stringify(emitted)).not.toContain('secret-owner');
  });

  it('records outcome tool_error for an unsuccessful provider result', async () => {
    const { useCase, gateway, emitted } = setup();
    gateway.result = {
      successful: false,
      data: '',
      error: 'x',
      truncated: false,
    };
    await useCase.execute(INPUT);
    expect((emitted[0].payload as { outcome: string }).outcome).toBe(
      'tool_error',
    );
  });

  it('404s an unknown job without calling anything', async () => {
    const { useCase, gateway } = setup({ job: null });
    await expect(useCase.execute(INPUT)).rejects.toThrow(NotFoundException);
    expect(gateway.executeCalls).toHaveLength(0);
  });

  it('409s a job that is not gathering', async () => {
    const { useCase, gateway, jobs } = setup({
      job: makeGatheringJob({ status: JobStatus.Completed }),
    });
    await expect(useCase.execute(INPUT)).rejects.toThrow(ConflictException);
    expect(jobs.incrementCalls).toBe(0);
    expect(gateway.executeCalls).toHaveLength(0);
  });

  it('403s a provider the job did not request', async () => {
    const { useCase } = setup({
      job: makeGatheringJob({ connectors: ['notion'] }),
      connections: [
        makeConnection(ConnectorProvider.Github),
        makeConnection(ConnectorProvider.Notion),
      ],
    });
    await expect(useCase.execute(INPUT)).rejects.toThrow(ForbiddenException);
  });

  it('403s a requested provider without an active connection', async () => {
    const { useCase, gateway } = setup({ connections: [] });
    await expect(useCase.execute(INPUT)).rejects.toThrow(ForbiddenException);
    expect(gateway.executeCalls).toHaveLength(0);
  });

  it.each(['GITHUB_CREATE_AN_ISSUE', 'TRELLO_GET_BOARDS'])(
    '403s tool %s by policy without burning budget',
    async (tool) => {
      const { useCase, jobs, gateway } = setup();
      await expect(useCase.execute({ ...INPUT, tool })).rejects.toThrow(
        ForbiddenException,
      );
      expect(jobs.incrementCalls).toBe(0);
      expect(gateway.executeCalls).toHaveLength(0);
    },
  );

  it('429s once the budget is used up and does not execute', async () => {
    const { useCase, gateway } = setup({ max: 2 });
    await useCase.execute(INPUT);
    await useCase.execute(INPUT);

    const err = await useCase.execute(INPUT).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
    expect(gateway.executeCalls).toHaveLength(2);
  });

  it('409s when the job left gathering between the check and the increment', async () => {
    const { useCase, gateway } = setup({
      afterLost: makeGatheringJob({ status: JobStatus.Planning }),
      job: makeGatheringJob({ toolCalls: 2 }),
      max: 2,
    });
    await expect(useCase.execute(INPUT)).rejects.toThrow(ConflictException);
    expect(gateway.executeCalls).toHaveLength(0);
  });

  it('maps a timeout to 504 and audits it, without refunding', async () => {
    const { useCase, gateway, emitted, jobs } = setup();
    gateway.executeError = new ConnectorToolTimeoutError();
    await expect(useCase.execute(INPUT)).rejects.toThrow(
      GatewayTimeoutException,
    );
    expect((emitted[0].payload as { outcome: string }).outcome).toBe('timeout');
    expect(jobs.refundCalls).toBe(0);
    expect(jobs.job?.toolCalls).toBe(1);
  });

  it('maps an upstream failure to 502, audits it and refunds the budget unit', async () => {
    const { useCase, gateway, emitted, jobs } = setup();
    gateway.executeError = new ConnectorToolUpstreamError();
    await expect(useCase.execute(INPUT)).rejects.toThrow(BadGatewayException);
    expect((emitted[0].payload as { outcome: string }).outcome).toBe(
      'upstream_error',
    );
    expect(jobs.refundCalls).toBe(1);
    expect(jobs.job?.toolCalls).toBe(0);
  });

  it('maps a gateway-side policy rejection to 403 and refunds', async () => {
    const { useCase, gateway, jobs } = setup();
    gateway.executeError = new ConnectorToolNotAllowedError();
    await expect(useCase.execute(INPUT)).rejects.toThrow(ForbiddenException);
    expect(jobs.refundCalls).toBe(1);
  });

  it('rethrows an unexpected gateway error (500) and audits internal_error', async () => {
    const { useCase, gateway, emitted, jobs } = setup();
    const boom = new Error('weird');
    gateway.executeError = boom;
    await expect(useCase.execute(INPUT)).rejects.toBe(boom);
    expect((emitted[0].payload as { outcome: string }).outcome).toBe(
      'internal_error',
    );
    expect(jobs.refundCalls).toBe(0);
  });
});
