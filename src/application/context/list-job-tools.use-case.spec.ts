import {
  BadGatewayException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { ConnectorToolUpstreamError } from '../../domain/connectors/connector-tool-gateway.port';
import { ConnectorProvider } from '../../domain/connectors/connector-provider';
import { ConnectorStatus } from '../../domain/connectors/connector-status';
import { JobStatus } from '../../domain/context/planning-job';
import {
  FakeConnectionRepository,
  FakeJobRepository,
  FakeToolGateway,
  makeConnection,
  makeGatheringJob,
} from './job-tools-testing-fakes';
import { ListJobToolsUseCase } from './list-job-tools.use-case';

function setup(opts: {
  job?: ReturnType<typeof makeGatheringJob> | null;
  connections?: ReturnType<typeof makeConnection>[];
}) {
  const gateway = new FakeToolGateway();
  gateway.tools = [
    {
      name: 'GITHUB_GET_A_REPOSITORY',
      description: 'd',
      provider: ConnectorProvider.Github,
      inputSchema: {},
    },
    {
      name: 'NOTION_FETCH_DATA',
      description: 'd',
      provider: ConnectorProvider.Notion,
      inputSchema: {},
    },
  ];
  const job = opts.job === undefined ? makeGatheringJob() : opts.job;
  const useCase = new ListJobToolsUseCase(
    new FakeJobRepository(job).asRepo(),
    new FakeConnectionRepository(
      opts.connections ?? [makeConnection(ConnectorProvider.Github)],
    ).asRepo(),
    gateway,
  );
  return { useCase, gateway };
}

describe('ListJobToolsUseCase', () => {
  it('404s an unknown job', async () => {
    const { useCase } = setup({ job: null });
    await expect(useCase.execute('x')).rejects.toThrow(NotFoundException);
  });

  it('409s a job that is not gathering', async () => {
    const { useCase } = setup({
      job: makeGatheringJob({ status: JobStatus.Planning }),
    });
    await expect(useCase.execute('job-1')).rejects.toThrow(ConflictException);
  });

  it('lists tools only for requested connectors with an active connection', async () => {
    const { useCase, gateway } = setup({
      job: makeGatheringJob({ connectors: ['github', 'notion', 'trello'] }),
      connections: [makeConnection(ConnectorProvider.Github)],
    });

    const tools = await useCase.execute('job-1');

    expect(tools.map((t) => t.name)).toEqual(['GITHUB_GET_A_REPOSITORY']);
    expect(gateway.listCalls).toEqual([ConnectorProvider.Github]);
  });

  it('skips a requested connector whose connection is not active', async () => {
    const { useCase, gateway } = setup({
      connections: [], // findActiveByUser returns only active rows
    });
    await expect(useCase.execute('job-1')).resolves.toEqual([]);
    expect(gateway.listCalls).toEqual([]);
  });

  it('skips an active row without a composio account id', async () => {
    const { useCase } = setup({
      connections: [
        makeConnection(ConnectorProvider.Github, {
          composioAccountId: null,
          status: ConnectorStatus.Active,
        }),
      ],
    });
    await expect(useCase.execute('job-1')).resolves.toEqual([]);
  });

  it('rethrows an unexpected gateway error so it becomes a 500', async () => {
    const { useCase, gateway } = setup({});
    const boom = new Error('boom');
    gateway.listError = boom;
    await expect(useCase.execute('job-1')).rejects.toBe(boom);
  });

  it('maps an upstream gateway failure to 502', async () => {
    const { useCase, gateway } = setup({});
    gateway.listError = new ConnectorToolUpstreamError();
    await expect(useCase.execute('job-1')).rejects.toThrow(BadGatewayException);
  });
});
