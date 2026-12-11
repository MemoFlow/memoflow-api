/**
 * Idempotent dev seed. Run via `npm run db:seed` (databases must be up).
 *
 * Grows with the feature modules: each module adds its own seed block below,
 * guarded by an existence check so re-running never duplicates data.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import { validateCitations } from '../src/application/context/planning-citations';
import { PlanningPipeline } from '../src/application/context/planning-pipeline';
import { AI_NOTICE_VERSION } from '../src/domain/ai/ai-consent';
import { JobStatus } from '../src/domain/context/planning-job';
import dataSource from '../src/infrastructure/persistence/typeorm.data-source';
import { ConnectorConnectionOrmEntity } from '../src/infrastructure/persistence/connectors/connector-connection.orm-entity';
import { PlanningJobSchema } from '../src/infrastructure/persistence/context/planning-job.schema';
import { DailyMissionOrmEntity } from '../src/infrastructure/persistence/gamification/daily-mission.orm-entity';
import { UserOrmEntity } from '../src/infrastructure/persistence/users/user.orm-entity';

const BCRYPT_SALT_ROUNDS = 10;

// Roadmap item 6 (gamification) — a few daily missions active "today"
// (UTC calendar day, matching `DailyMissionTypeOrmRepository.findActiveOn`).
// `code` is the natural idempotency key (re-running the seed for the same
// day must never create duplicates).
const SEED_DAILY_MISSIONS = [
  {
    code: 'write-3-sections',
    description: 'Update 3 sections today',
    xpReward: 15,
    criteria: { event: 'section.updated', target: 3 },
  },
  {
    code: 'create-a-section',
    description: 'Create a new section today',
    xpReward: 10,
    criteria: { event: 'section.created', target: 1 },
  },
  {
    code: 'start-a-document',
    description: 'Start a new document today',
    xpReward: 20,
    criteria: { event: 'document.created', target: 1 },
  },
];

// Prompts are not seeded: the PromptSystem migration inserts the active ones.

const SEED_USERS = [
  {
    email: 'admin@memoflow.dev',
    password: 'dev-password-123',
    displayName: 'Admin Dev',
    role: 'admin',
  },
  {
    email: 'writer@memoflow.dev',
    password: 'dev-password-123',
    displayName: 'Writer Dev',
    role: 'user',
  },
  {
    email: 'demo@memoflow.dev',
    password: 'dev-password-123',
    displayName: 'Demo Dev',
    role: 'user',
    aiConsent: true,
  },
];

// KAN-89 demo mode: the demo user gets a fake active Trello connection and
// one completed planning job, written exactly as the RabbitMQ -> n8n path
// would have left them. The API has no demo branch: it reads this history.
// Re-gathering live fails (the Composio account id is fake).
const DEMO_EMAIL = 'demo@memoflow.dev';
const DEMO_COMPOSIO_ACCOUNT_ID = 'demo-trello';
// Fixed id: the API has no route listing a user's jobs, so clients reach the
// demo job by this id (`GET /planning-jobs/:id`). Also the idempotency key.
const DEMO_JOB_ID = '000000000000000000000089';
const DEMO_PROMPT =
  "Propose-moi une problématique pour mon rapport d'alternance à partir de mes boards Trello.";
const DEMO_MODEL = 'meta-llama/llama-3.3-70b-instruct:free';
// One chunk per board, already in the n8n "Analyser résultat Trello" format.
const DEMO_TRELLO_BOARDS = readFileSync(
  join(__dirname, 'fixtures', 'trello-demo.md'),
  'utf8',
)
  .split(/^---$/m)
  .map((board) => board.trim())
  .filter((board) => board !== '');
const DEMO_RESULT = {
  suggestions: [
    "Problématique : en quoi la refonte du parcours d'onboarding améliore-t-elle l'activation des nouveaux clients d'un éditeur SaaS B2B ? [S1, S2]",
    "Relier la problématique au taux d'activation à 7 jours, l'indicateur déjà défini dans la mission, comme le demande la tutrice. [S1, S2]",
    "Appuyer la méthodologie sur les entretiens clients, l'analyse des tickets support et le test A/B prévu. [S1, S2]",
  ],
  outline:
    "1. Contexte : un parcours d'inscription en 14 écrans et 38 % des tickets support sur la configuration initiale [S1]\n" +
    '2. Revue de littérature : activation, rétention et valeur perçue en SaaS [S2]\n' +
    '3. Méthodologie : entretiens, analyse des tickets, test A/B [S1, S2]\n' +
    '4. Résultats et indicateurs : activation à 7 jours, délai avant le premier projet, volume de tickets [S1]\n' +
    '5. Limites et recommandations [S2]',
  sources: ['S1', 'S2'],
  model: DEMO_MODEL,
};

// Dev seed data must never reach the staging or production databases.
const nodeEnv = process.env.NODE_ENV ?? 'development';
if (nodeEnv === 'staging' || nodeEnv === 'production') {
  console.error(
    `[seed] refusing to run with NODE_ENV=${nodeEnv} — this seed is for development/test only`,
  );
  process.exit(1);
}

async function main(): Promise<void> {
  await dataSource.initialize();
  console.log('[seed] connected to PostgreSQL');

  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) throw new Error('MONGODB_URI is not set');
  await mongoose.connect(mongoUri);
  console.log('[seed] connected to MongoDB');

  const userRepository = dataSource.getRepository(UserOrmEntity);
  for (const seedUser of SEED_USERS) {
    const existing = await userRepository.findOne({
      where: { email: seedUser.email },
    });
    if (existing) {
      console.log(`[seed] user ${seedUser.email} already exists — skipping`);
      continue;
    }

    const passwordHash = await bcrypt.hash(
      seedUser.password,
      BCRYPT_SALT_ROUNDS,
    );
    await userRepository.save(
      userRepository.create({
        email: seedUser.email,
        passwordHash,
        displayName: seedUser.displayName,
        role: seedUser.role,
        emailVerifiedAt: new Date(),
        ...(seedUser.aiConsent && {
          aiConsentAt: new Date(),
          aiConsentVersion: AI_NOTICE_VERSION,
        }),
      }),
    );
    console.log(`[seed] created user ${seedUser.email}`);
  }

  const dailyMissionRepository = dataSource.getRepository(
    DailyMissionOrmEntity,
  );
  const today = new Date();
  const todayDateOnly = today.toISOString().slice(0, 10);
  for (const seedMission of SEED_DAILY_MISSIONS) {
    const existing = await dailyMissionRepository
      .createQueryBuilder('mission')
      .where('mission.code = :code', { code: seedMission.code })
      .andWhere('mission.active_date = :activeDate', {
        activeDate: todayDateOnly,
      })
      .getOne();
    if (existing) {
      console.log(
        `[seed] daily mission "${seedMission.code}" for ${todayDateOnly} already exists — skipping`,
      );
      continue;
    }

    await dailyMissionRepository.save(
      dailyMissionRepository.create({
        code: seedMission.code,
        description: seedMission.description,
        xpReward: seedMission.xpReward,
        criteria: seedMission.criteria,
        activeDate: today,
      }),
    );
    console.log(
      `[seed] created daily mission "${seedMission.code}" for ${todayDateOnly}`,
    );
  }

  const demoUser = await userRepository.findOneOrFail({
    where: { email: DEMO_EMAIL },
  });
  const connectionRepository = dataSource.getRepository(
    ConnectorConnectionOrmEntity,
  );
  if (
    await connectionRepository.findOne({
      where: { userId: demoUser.id, provider: 'trello' },
    })
  ) {
    console.log('[seed] demo Trello connection already exists — skipping');
  } else {
    await connectionRepository.save(
      connectionRepository.create({
        userId: demoUser.id,
        provider: 'trello',
        composioAccountId: DEMO_COMPOSIO_ACCOUNT_ID,
        status: 'active',
        connectedAt: new Date(),
      }),
    );
    console.log('[seed] created demo Trello connection');
  }

  const PlanningJobModel = mongoose.model('PlanningJob', PlanningJobSchema);
  if (await PlanningJobModel.exists({ _id: DEMO_JOB_ID })) {
    console.log('[seed] demo planning job already exists — skipping');
  } else {
    const chunks = DEMO_TRELLO_BOARDS.map((content) => ({
      provider: 'trello',
      content,
      tokenEstimate: Math.ceil(content.length / 4),
    }));
    // The real pipeline's own `prepare` builds `context_used.retrieval`; the
    // demo user has no documents, so section retrieval finds nothing.
    const pipeline = new PlanningPipeline(
      { plan: () => Promise.reject(new Error('not used by the seed')) },
      { search: () => Promise.resolve([]) },
    );
    const prepared = await pipeline.prepare(
      {
        userId: demoUser.id,
        documentId: null,
        sectionId: null,
        prompt: DEMO_PROMPT,
      },
      { chunks },
    );
    const { model, ...result } = validateCitations(
      DEMO_RESULT,
      prepared.sources,
    );
    // As the real path records it: the active 'planning' prompt's version.
    const [activePrompt] = await dataSource.query<Array<{ version: string }>>(
      `SELECT "version" FROM "prompts" WHERE "feature_type" = 'planning' AND "is_active" = true LIMIT 1`,
    );
    const finishedAt = new Date();
    const startedAt = new Date(finishedAt.getTime() - 42_000);
    const job = new PlanningJobModel({
      _id: DEMO_JOB_ID,
      user_id: demoUser.id,
      status: JobStatus.Completed,
      prompt: DEMO_PROMPT,
      connectors: ['trello'],
      prompt_version: activePrompt?.version ?? null,
      context_used: prepared.contextUsed,
      result,
      created_at: new Date(startedAt.getTime() - 1_000),
      started_at: startedAt,
      finished_at: finishedAt,
      // n8n sends one data chunk per board, then the terminal `completed`
      // status chunk.
      chunk_sequences: [...chunks.keys(), chunks.length],
      data_chunks: chunks.map((chunk, sequence) => ({
        sequence,
        provider: chunk.provider,
        content: chunk.content,
        token_estimate: chunk.tokenEstimate,
      })),
    });
    // `model` is a schema-only path (see planning-job.schema.ts).
    job.set('model', model);
    await job.save();
    console.log(`[seed] created demo planning job ${job.id}`);
  }

  await mongoose.disconnect();
  await dataSource.destroy();
}

main().catch((err) => {
  console.error('[seed] failed:', err);
  process.exit(1);
});
