import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaDefinition } from 'mongoose';
import { JobStatus } from '../../../domain/context/planning-job';

/**
 * Mongoose ODM entity for the `planning_jobs` collection (see
 * docs/database-schema.md). Field names stay snake_case in Mongo to match
 * the schema doc; the repository's `toDomain` mapper converts to the
 * camelCase domain `PlanningJob`.
 *
 * `prompt_version`/`context_used` arrive with roadmap item 5 (AI layer);
 * `document_id`/`section_id` are now bound at submission time (also item 5).
 */
@Schema({ collection: 'planning_jobs' })
export class PlanningJobOdmEntity {
  @Prop({ type: String, required: true, index: true })
  user_id: string;

  @Prop({ type: String, default: null, index: true })
  document_id: string | null;

  @Prop({ type: String, default: null })
  section_id: string | null;

  @Prop({
    type: String,
    enum: JobStatus,
    required: true,
    default: JobStatus.Pending,
    index: true,
  })
  status: JobStatus;

  @Prop({ type: String, required: true })
  prompt: string;

  @Prop({ type: [String], default: [] })
  connectors: string[];

  // Roadmap item 5 (AI layer) — recorded by the worker (ProcessPlanningJobUseCase)
  // from the active 'planning' prompt; null until the job runs.
  @Prop({ type: String, default: null })
  prompt_version: string | null;

  // Roadmap item 5 (AI layer) — the context-gatherer result used for this
  // run; null until the job runs. Flexible shape (varies by connector).
  @Prop({ type: Object, default: null })
  context_used: Record<string, unknown> | null;

  @Prop({ type: Object, default: null })
  result: Record<string, unknown> | null;

  @Prop({ type: String, default: null })
  error_code: string | null;

  @Prop({ type: String, default: null })
  error_message: string | null;

  @Prop({ type: Date, required: true, default: () => new Date() })
  created_at: Date;

  @Prop({ type: Date, default: null })
  started_at: Date | null;

  @Prop({ type: Date, default: null })
  finished_at: Date | null;

  // RabbitMQ context-engine transport (docs/contracts/context-engine.md §3-4).
  // Guards `appendResultChunk`'s idempotent-by-`(job_id, sequence)` append:
  // a chunk's sequence is pushed here (regardless of `data`/`status` type)
  // so a redelivered/duplicate chunk is rejected by the atomic
  // `chunk_sequences: { $ne: sequence }` filter instead of double-processed.
  @Prop({ type: [Number], default: [] })
  chunk_sequences: number[];

  // Accumulated `data` chunks (sequence-ordered by push order), assembled
  // into `context_used` once the terminal `completed` status chunk arrives.
  @Prop({ type: [Object], default: [] })
  data_chunks: Array<{
    sequence: number;
    provider: string;
    content: string;
    token_estimate: number | null;
  }>;

  // Provider rate-limit retries of the planning phase: how many were
  // scheduled, and when the pending one is due (null when none).
  @Prop({ type: Number, default: 0 })
  planning_retry_count: number;

  @Prop({ type: Date, default: null })
  next_retry_at: Date | null;

  // Connector tool calls made by the context engine through the API tool
  // gateway; capped per job by `CE_TOOL_CALL_MAX_PER_JOB`.
  @Prop({ type: Number, default: 0 })
  tool_calls: number;
}

export type PlanningJobDocument = HydratedDocument<PlanningJobOdmEntity>;

export const PlanningJobSchema =
  SchemaFactory.createForClass(PlanningJobOdmEntity);

// Model that served the planning call (the router may pick another than
// configured); null until the job runs or when the planner doesn't report
// one. Added on the schema rather than as a class property: `model` is also
// the name of a method on Mongoose documents, so a class field would clash
// with `HydratedDocument`. Read it with `doc.get('model')`.
PlanningJobSchema.add({
  model: { type: String, default: null },
} as SchemaDefinition);
