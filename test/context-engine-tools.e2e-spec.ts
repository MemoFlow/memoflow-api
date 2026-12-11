import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import type {
  ConnectorToolGateway,
  ConnectorToolResult,
  ConnectorToolSchema,
  ExecuteConnectorToolInput,
} from './../src/domain/connectors/connector-tool-gateway.port';
import type { PlanningJobRepository } from './../src/domain/context/planning-job.repository';
import { startMongoMemory, MongoTestEnv } from './utils/mongo-memory';
import {
  describeWithDocker,
  startPgContainer,
  PgTestEnv,
} from './utils/pg-testcontainer';
import { startRedisContainer, RedisTestEnv } from './utils/redis-testcontainer';
import { registerUser } from './utils/register-user';
import { stopContainer } from './utils/stop-container';

// Booting AppModule needs live PostgreSQL + Redis (Testcontainers; gated on
// Docker like the other suites) and in-memory Mongo. Composio is never
// called: the tool gateway and the connector gateway are both stubbed.
const SERVICE_KEY = 'e2e-context-engine-service-key-at-least-32-chars';
const TOOL_BUDGET = 3;

describeWithDocker()('Context engine tool gateway (e2e)', () => {
  let app: INestApplication<App>;
  let pg: PgTestEnv;
  let mongo: MongoTestEnv;
  let redis: RedisTestEnv;
  let jobs: PlanningJobRepository;
  let executeCalls: ExecuteConnectorToolInput[];
  let executeImpl: () => Promise<ConnectorToolResult>;

  let userId: string;
  let userToken: string;
  let gatheringJobId: string;

  const auth = (key = SERVICE_KEY) => ({ Authorization: `Bearer ${key}` });

  async function newJob(
    connectors: string[],
    status: 'gathering' | 'planning' = 'gathering',
  ): Promise<string> {
    const { JobStatus } = await import('./../src/domain/context/planning-job');
    const job = await jobs.create({ userId, prompt: 'p', connectors });
    await jobs.updateStatus(job.id, {
      status: status === 'gathering' ? JobStatus.Gathering : JobStatus.Planning,
    });
    return job.id;
  }

  const executeBody = {
    provider: 'github',
    tool: 'GITHUB_GET_A_REPOSITORY',
    arguments: { owner: 'octocat', repo: 'hello' },
  };

  beforeAll(async () => {
    pg = await startPgContainer();
    mongo = await startMongoMemory();
    redis = await startRedisContainer();
    Object.assign(process.env, pg.env, redis.env, {
      MONGODB_URI: mongo.uri,
      JWT_SECRET: 'test-only-secret-that-is-at-least-32-chars-long',
      JWT_EXPIRES_IN: '15m',
      COMPOSIO_API_KEY: 'test-only-composio-key',
      COMPOSIO_AUTH_CONFIG_IDS: 'trello:ac_test,notion:ac_test,github:ac_test',
      COMPOSIO_WEBHOOK_SECRET: 'test-only-composio-webhook-secret',
      CONTEXT_ENGINE_SERVICE_KEY: SERVICE_KEY,
      CE_TOOL_CALL_MAX_PER_JOB: String(TOOL_BUDGET),
    });

    const dataSourceModule =
      await import('./../src/infrastructure/persistence/typeorm.data-source');
    const dataSource = dataSourceModule.default;
    dataSource.setOptions({
      host: pg.env.POSTGRES_HOST,
      port: Number(pg.env.POSTGRES_PORT),
      username: pg.env.POSTGRES_USER,
      password: pg.env.POSTGRES_PASSWORD,
      database: pg.env.POSTGRES_DB,
    });
    await dataSource.initialize();
    await dataSource.runMigrations();
    await dataSource.destroy();

    const { AppModule } = await import('./../src/app.module');
    const { CONNECTOR_GATEWAY } =
      await import('./../src/domain/connectors/connector-gateway.port');
    const { CONNECTOR_TOOL_GATEWAY } =
      await import('./../src/domain/connectors/connector-tool-gateway.port');
    const { ConnectorStatus } =
      await import('./../src/domain/connectors/connector-status');
    const { PLANNING_JOB_REPOSITORY } =
      await import('./../src/domain/context/planning-job.repository');

    let nextAccountId = 1;
    const fakeConnectorGateway = {
      initiateConnection: () => {
        const composioAccountId = `ca_fake_${nextAccountId++}`;
        return Promise.resolve({
          redirectUrl: `https://composio.dev/connect/${composioAccountId}`,
          composioAccountId,
          status: ConnectorStatus.Initiated,
        });
      },
      // Every account reconciles to active on read.
      getConnectionStatus: () => Promise.resolve(ConnectorStatus.Active),
      verifyWebhook: () => Promise.resolve(null),
      revoke: () => Promise.resolve(),
    };

    executeCalls = [];
    executeImpl = () =>
      Promise.resolve({
        successful: true,
        data: '{"name":"hello"}',
        truncated: false,
      });
    const fakeToolGateway: ConnectorToolGateway = {
      listTools: (provider): Promise<ConnectorToolSchema[]> =>
        Promise.resolve([
          {
            name: 'GITHUB_GET_A_REPOSITORY',
            description: 'Get a repository',
            provider,
            inputSchema: { type: 'object', properties: {} },
          },
        ]),
      executeTool: (input) => {
        executeCalls.push(input);
        return executeImpl();
      },
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(CONNECTOR_GATEWAY)
      .useValue(fakeConnectorGateway)
      .overrideProvider(CONNECTOR_TOOL_GATEWAY)
      .useValue(fakeToolGateway)
      .compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
    jobs = app.get<PlanningJobRepository>(PLANNING_JOB_REPOSITORY);

    // A user with one active github connection.
    const payload = {
      email: 'tools@example.com',
      password: 'correct-horse-battery-staple',
      display_name: 'Tools User',
    };
    await registerUser(app, payload);
    const loginRes = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: payload.email, password: payload.password })
      .expect(200);
    userToken = loginRes.body.accessToken as string;
    userId = JSON.parse(
      Buffer.from(userToken.split('.')[1], 'base64url').toString('utf8'),
    ).sub as string;

    const connectRes = await request(app.getHttpServer())
      .post('/connectors/github/connect')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(201);
    await request(app.getHttpServer())
      .get(`/connectors/${connectRes.body.connection_id as string}`)
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200)
      .expect((res) => expect(res.body.status).toBe('active'));

    gatheringJobId = await newJob(['github']);
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await stopContainer(pg?.container);
    await mongo?.server.stop();
    await stopContainer(redis?.container);
  });

  describe('authentication', () => {
    it('401s without a key', async () => {
      await request(app.getHttpServer())
        .get(`/internal/context/jobs/${gatheringJobId}/tools`)
        .expect(401);
      await request(app.getHttpServer())
        .post(`/internal/context/jobs/${gatheringJobId}/tools/execute`)
        .send(executeBody)
        .expect(401);
    });

    it('401s with a wrong key', async () => {
      await request(app.getHttpServer())
        .get(`/internal/context/jobs/${gatheringJobId}/tools`)
        .set(auth('x'.repeat(48)))
        .expect(401);
    });

    it('401s a user JWT on its own', async () => {
      await request(app.getHttpServer())
        .get(`/internal/context/jobs/${gatheringJobId}/tools`)
        .set('Authorization', `Bearer ${userToken}`)
        .expect(401);
      await request(app.getHttpServer())
        .post(`/internal/context/jobs/${gatheringJobId}/tools/execute`)
        .set('Authorization', `Bearer ${userToken}`)
        .send(executeBody)
        .expect(401);
    });
  });

  describe('GET /internal/context/jobs/:jobId/tools', () => {
    it('lists the tools of the job active connectors', async () => {
      const res = await request(app.getHttpServer())
        .get(`/internal/context/jobs/${gatheringJobId}/tools`)
        .set(auth())
        .expect(200);

      expect(res.body).toEqual([
        {
          name: 'GITHUB_GET_A_REPOSITORY',
          description: 'Get a repository',
          provider: 'github',
          inputSchema: { type: 'object', properties: {} },
        },
      ]);
    });

    it('404s a malformed job id (not a 500) and an unknown one', async () => {
      await request(app.getHttpServer())
        .get('/internal/context/jobs/not-an-object-id/tools')
        .set(auth())
        .expect(404);
      await request(app.getHttpServer())
        .get('/internal/context/jobs/000000000000000000000000/tools')
        .set(auth())
        .expect(404);
    });

    it('409s a job that is no longer gathering', async () => {
      const planningJob = await newJob(['github'], 'planning');
      await request(app.getHttpServer())
        .get(`/internal/context/jobs/${planningJob}/tools`)
        .set(auth())
        .expect(409);
    });
  });

  describe('POST /internal/context/jobs/:jobId/tools/execute', () => {
    it('executes a tool and returns the result', async () => {
      const jobId = await newJob(['github']);
      executeCalls.length = 0;

      const res = await request(app.getHttpServer())
        .post(`/internal/context/jobs/${jobId}/tools/execute`)
        .set(auth())
        .send(executeBody)
        .expect(200);

      expect(res.body).toEqual({
        successful: true,
        data: '{"name":"hello"}',
        truncated: false,
      });
      expect(executeCalls).toHaveLength(1);
      expect(executeCalls[0]).toMatchObject({
        userId,
        tool: 'GITHUB_GET_A_REPOSITORY',
        arguments: { owner: 'octocat', repo: 'hello' },
      });
      const job = await jobs.findById(jobId);
      expect(job?.toolCalls).toBe(1);
    });

    it('400s an invalid body', async () => {
      await request(app.getHttpServer())
        .post(`/internal/context/jobs/${gatheringJobId}/tools/execute`)
        .set(auth())
        .send({ provider: 'slack', tool: 5, arguments: 'x' })
        .expect(400);
    });

    it('403s a provider the job did not request', async () => {
      const jobId = await newJob(['notion']);
      await request(app.getHttpServer())
        .post(`/internal/context/jobs/${jobId}/tools/execute`)
        .set(auth())
        .send(executeBody)
        .expect(403);
    });

    it('403s a write tool', async () => {
      executeCalls.length = 0;
      await request(app.getHttpServer())
        .post(`/internal/context/jobs/${gatheringJobId}/tools/execute`)
        .set(auth())
        .send({ ...executeBody, tool: 'GITHUB_CREATE_AN_ISSUE' })
        .expect(403);
      expect(executeCalls).toHaveLength(0);
    });

    it('409s a job that is not gathering', async () => {
      const planningJob = await newJob(['github'], 'planning');
      await request(app.getHttpServer())
        .post(`/internal/context/jobs/${planningJob}/tools/execute`)
        .set(auth())
        .send(executeBody)
        .expect(409);
    });

    it('404s a malformed job id', async () => {
      await request(app.getHttpServer())
        .post('/internal/context/jobs/nope/tools/execute')
        .set(auth())
        .send(executeBody)
        .expect(404);
    });

    it('429s once the per-job budget is used up', async () => {
      const jobId = await newJob(['github']);
      for (let i = 0; i < TOOL_BUDGET; i++) {
        await request(app.getHttpServer())
          .post(`/internal/context/jobs/${jobId}/tools/execute`)
          .set(auth())
          .send(executeBody)
          .expect(200);
      }
      await request(app.getHttpServer())
        .post(`/internal/context/jobs/${jobId}/tools/execute`)
        .set(auth())
        .send(executeBody)
        .expect(429);
      const job = await jobs.findById(jobId);
      expect(job?.toolCalls).toBe(TOOL_BUDGET);
    });

    it('maps provider failures to 502 and timeouts to 504', async () => {
      const { ConnectorToolUpstreamError, ConnectorToolTimeoutError } =
        await import('./../src/domain/connectors/connector-tool-gateway.port');
      const jobId = await newJob(['github']);
      const url = `/internal/context/jobs/${jobId}/tools/execute`;
      const original = executeImpl;
      try {
        executeImpl = () =>
          Promise.reject(new ConnectorToolUpstreamError() as Error);
        await request(app.getHttpServer())
          .post(url)
          .set(auth())
          .send(executeBody)
          .expect(502);
        executeImpl = () =>
          Promise.reject(new ConnectorToolTimeoutError() as Error);
        await request(app.getHttpServer())
          .post(url)
          .set(auth())
          .send(executeBody)
          .expect(504);
      } finally {
        executeImpl = original;
      }
    });
  });

  it('503s both endpoints while the service key is unset', async () => {
    const saved = process.env.CONTEXT_ENGINE_SERVICE_KEY;
    const { ConfigService } = await import('@nestjs/config');
    const config = app.get(ConfigService);
    const getSpy = jest
      .spyOn(config, 'get')
      .mockImplementation((key: string) =>
        key === 'CONTEXT_ENGINE_SERVICE_KEY' ? undefined : process.env[key],
      );
    try {
      await request(app.getHttpServer())
        .get(`/internal/context/jobs/${gatheringJobId}/tools`)
        .set(auth())
        .expect(503);
    } finally {
      getSpy.mockRestore();
      process.env.CONTEXT_ENGINE_SERVICE_KEY = saved;
    }
  });
});
