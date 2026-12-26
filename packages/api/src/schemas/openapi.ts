import { Type, type Static } from '@sinclair/typebox';
import {
  CustomRuleModeSchema,
  CustomRuleSchema,
  EntityTypeSchema,
  FeedStreamFilterSchema,
  JobLaneSchema,
  JobOutcomeSchema,
  JobStatusSchema,
  JobTypeSchema,
  PipelineStageSchema,
  ReactionInputSchema,
  ReactionTypeSchema,
  SourceDefaultEntityTypeSchema,
  SourceExtractionModeSchema,
  SourceStatusSchema,
  SourceTypeSchema,
} from '@paintel/shared';

export const ErrorResponseSchema = Type.Object({
  error: Type.String(),
  message: Type.String(),
});

export const ServiceHeartbeatSchema = Type.Object({
  ok: Type.Boolean(),
  latency_ms: Type.Union([Type.Number(), Type.Null()]),
  detail: Type.Optional(Type.String()),
});

export const OllamaPauseStateSchema = Type.Object({
  paused: Type.Boolean(),
  pause_until: Type.Union([Type.String(), Type.Null()]),
});

export const PauseOllamaBodySchema = Type.Object({
  paused: Type.Boolean(),
  duration_mins: Type.Optional(
    Type.Union([Type.Number({ exclusiveMinimum: 0, maximum: 43200 }), Type.Null()])
  ),
});

export const SystemSettingsSchema = Type.Object({
  default_poll_interval_mins: Type.Integer({ minimum: 1, maximum: 10080 }),
});

export const PatchSystemSettingsBodySchema = Type.Object({
  default_poll_interval_mins: Type.Optional(Type.Integer({ minimum: 1, maximum: 10080 })),
});

export const HealthResponseSchema = Type.Object({
  status: Type.Union([Type.Literal('ok'), Type.Literal('degraded')]),
  version: Type.String(),
  timestamp: Type.String(),
  ollama_pause: OllamaPauseStateSchema,
  services: Type.Object({
    postgres: ServiceHeartbeatSchema,
    ollama: ServiceHeartbeatSchema,
    miniflux: ServiceHeartbeatSchema,
    firecrawl: ServiceHeartbeatSchema,
    searxng: ServiceHeartbeatSchema,
    ntfy: ServiceHeartbeatSchema,
  }),
  ollama_ps: Type.Array(
    Type.Object({
      name: Type.String(),
      size_vram: Type.Optional(Type.Number()),
      context_length: Type.Optional(Type.Number()),
    })
  ),
  queues: Type.Object({
    active_jobs: Type.Number(),
    pending_null_embeddings: Type.Number(),
    pending_unenriched_stubs: Type.Number(),
  }),
  funnel_24h: Type.Array(
    Type.Object({
      stage: Type.String(),
      runs: Type.Number(),
      items_in: Type.Number(),
      items_out: Type.Number(),
      errors: Type.Number(),
      avg_duration_ms: Type.Union([Type.Number(), Type.Null()]),
    })
  ),
  recent_errors: Type.Array(
    Type.Object({
      id: Type.Number(),
      created_at: Type.String(),
      stage: Type.String(),
      source_id: Type.Union([Type.Number(), Type.Null()]),
      message: Type.String(),
    })
  ),
});

export const CustomRuleInputSchema = Type.Object({
  rule_hash: Type.Optional(Type.String()),
  prompt: Type.String({ minLength: 1, maxLength: 1000 }),
  mode: Type.Optional(CustomRuleModeSchema),
});

export const FeedSchema = Type.Object({
  id: Type.Number(),
  slug: Type.String(),
  name: Type.String(),
  allowed_types: Type.Array(EntityTypeSchema),
  include_source_ids: Type.Array(Type.Integer()),
  exclude_source_ids: Type.Array(Type.Integer()),
  require_all_tags: Type.Array(Type.String()),
  require_any_tags: Type.Array(Type.String()),
  exclude_tags: Type.Array(Type.String()),
  require_any_keywords: Type.Array(Type.String()),
  require_all_keywords: Type.Array(Type.String()),
  exclude_keywords: Type.Array(Type.String()),
  center_name: Type.Union([Type.String(), Type.Null()]),
  center_lat: Type.Union([Type.Number(), Type.Null()]),
  center_lng: Type.Union([Type.Number(), Type.Null()]),
  radius_miles: Type.Union([Type.Number(), Type.Null()]),
  include_remote: Type.Boolean(),
  max_price: Type.Union([Type.Number(), Type.Null()]),
  allow_unpriced: Type.Boolean(),
  only_free: Type.Boolean(),
  max_age_days: Type.Union([Type.Number(), Type.Null()]),
  seed_topics: Type.Array(Type.String()),
  has_seed_embedding: Type.Boolean(),
  custom_rules: Type.Array(CustomRuleSchema),
  auto_scout: Type.Boolean(),
  push_notify: Type.Boolean(),
  push_min_prob: Type.Number(),
  is_active: Type.Boolean(),
  positive_prototypes_count: Type.Optional(Type.Number()),
  negative_prototypes_count: Type.Optional(Type.Number()),
  created_at: Type.String(),
});
export type FeedDto = Static<typeof FeedSchema>;

export const UpsertFeedBodySchema = Type.Object({
  slug: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9-]{1,62}$' })),
  name: Type.String({ minLength: 1, maxLength: 120 }),
  allowed_types: Type.Optional(Type.Array(EntityTypeSchema, { minItems: 1 })),
  include_source_ids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
  exclude_source_ids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
  require_all_tags: Type.Optional(Type.Array(Type.String())),
  require_any_tags: Type.Optional(Type.Array(Type.String())),
  exclude_tags: Type.Optional(Type.Array(Type.String())),
  require_any_keywords: Type.Optional(Type.Array(Type.String())),
  require_all_keywords: Type.Optional(Type.Array(Type.String())),
  exclude_keywords: Type.Optional(Type.Array(Type.String())),
  center_name: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  center_lat: Type.Optional(Type.Union([Type.Number({ minimum: -90, maximum: 90 }), Type.Null()])),
  center_lng: Type.Optional(Type.Union([Type.Number({ minimum: -180, maximum: 180 }), Type.Null()])),
  radius_miles: Type.Optional(Type.Union([Type.Number({ minimum: 0.5, maximum: 5000 }), Type.Null()])),
  include_remote: Type.Optional(Type.Boolean()),
  max_price: Type.Optional(Type.Union([Type.Number({ minimum: 0 }), Type.Null()])),
  allow_unpriced: Type.Optional(Type.Boolean()),
  only_free: Type.Optional(Type.Boolean()),
  max_age_days: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 3650 }), Type.Null()])),
  seed_topics: Type.Optional(Type.Array(Type.String())),
  custom_rules: Type.Optional(Type.Array(CustomRuleInputSchema)),
  auto_scout: Type.Optional(Type.Boolean()),
  push_notify: Type.Optional(Type.Boolean()),
  push_min_prob: Type.Optional(Type.Number({ exclusiveMinimum: 0.0, exclusiveMaximum: 1.0 })),
  is_active: Type.Optional(Type.Boolean()),
});

export const ItemSourceRefSchema = Type.Object({
  id: Type.Number(),
  name: Type.String(),
});

export const FeedItemCardSchema = Type.Object({
  id: Type.Number(),
  source_id: Type.Union([Type.Number(), Type.Null()]),
  sources: Type.Array(ItemSourceRefSchema),
  url: Type.String(),
  entity_type: EntityTypeSchema,
  title: Type.String(),
  summary: Type.Union([Type.String(), Type.Null()]),
  image_url: Type.Union([Type.String(), Type.Null()]),
  published_at: Type.String(),
  starts_at: Type.Union([Type.String(), Type.Null()]),
  ends_at: Type.Union([Type.String(), Type.Null()]),
  is_all_day: Type.Boolean(),
  timezone: Type.String(),
  rrule: Type.Union([Type.String(), Type.Null()]),
  rrule_until: Type.Union([Type.String(), Type.Null()]),
  location_name: Type.Union([Type.String(), Type.Null()]),
  location_address: Type.Union([Type.String(), Type.Null()]),
  location_lat: Type.Union([Type.Number(), Type.Null()]),
  location_lng: Type.Union([Type.Number(), Type.Null()]),
  distance_miles: Type.Union([Type.Number(), Type.Null()]),
  is_remote: Type.Boolean(),
  price: Type.Union([Type.Number(), Type.Null()]),
  is_free: Type.Boolean(),
  tags: Type.Array(Type.String()),
  attributes: Type.Record(Type.String(), Type.Any()),
  is_leaf_enriched: Type.Boolean(),
  is_verifying: Type.Boolean(),
  reaction: Type.Union([ReactionTypeSchema, Type.Null()]),
  is_dismissed: Type.Boolean(),
  is_bookmarked: Type.Boolean(),
  bookmark_folder: Type.Union([Type.String(), Type.Null()]),
  bookmark_note: Type.Union([Type.String(), Type.Null()]),
  probability: Type.Number(),
  score_breakdown: Type.Object({
    z_base: Type.Number(),
    z_pos: Type.Number(),
    z_pos_combined: Type.Number(),
    z_neg: Type.Number(),
    z_source: Type.Number(),
    z_age: Type.Number(),
    z_jitter: Type.Number(),
  }),
});

export const FeedFilterCountsSchema = Type.Object({
  unseen: Type.Number(),
  liked: Type.Number(),
  all: Type.Number(),
});

export const FeedItemsResponseSchema = Type.Object({
  feed_slug: Type.String(),
  filter: FeedStreamFilterSchema,
  counts: FeedFilterCountsSchema,
  as_of_ts: Type.String(),
  refresh_seed: Type.Number(),
  limit: Type.Number(),
  offset: Type.Number(),
  has_more: Type.Boolean(),
  items: Type.Array(FeedItemCardSchema),
});

export const DismissBatchBodySchema = Type.Object({
  item_ids: Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1, maxItems: 200 }),
});

export const DismissBatchResponseSchema = Type.Object({
  ok: Type.Boolean(),
  feed_slug: Type.String(),
  dismissed_count: Type.Number(),
  item_ids: Type.Array(Type.Number()),
});

export const FilterFunnelResponseSchema = Type.Object({
  feed_slug: Type.String(),
  as_of_ts: Type.String(),
  stages: Type.Object({
    total_live: Type.Number(),
    after_types: Type.Number(),
    after_sources: Type.Number(),
    after_tags: Type.Number(),
    after_keywords: Type.Number(),
    after_geography: Type.Number(),
    after_price: Type.Number(),
    after_temporal: Type.Number(),
    after_custom_rules: Type.Number(),
    verifying_pending: Type.Number(),
  }),
});

export const CalendarOccurrenceSchema = Type.Object({
  item_id: Type.Number(),
  title: Type.String(),
  summary: Type.Union([Type.String(), Type.Null()]),
  url: Type.String(),
  image_url: Type.Union([Type.String(), Type.Null()]),
  occurrence_start: Type.String(),
  occurrence_end: Type.String(),
  is_all_day: Type.Boolean(),
  is_recurring: Type.Boolean(),
  timezone: Type.String(),
  location_name: Type.Union([Type.String(), Type.Null()]),
  is_remote: Type.Boolean(),
  price: Type.Union([Type.Number(), Type.Null()]),
  is_free: Type.Boolean(),
  tags: Type.Array(Type.String()),
  reaction: Type.Union([ReactionTypeSchema, Type.Null()]),
  is_bookmarked: Type.Boolean(),
});

export const UnscheduledEventSchema = Type.Object({
  id: Type.Number(),
  title: Type.String(),
  summary: Type.Union([Type.String(), Type.Null()]),
  url: Type.String(),
  location_name: Type.Union([Type.String(), Type.Null()]),
  price: Type.Union([Type.Number(), Type.Null()]),
  is_free: Type.Boolean(),
  tags: Type.Array(Type.String()),
  reaction: Type.Optional(Type.Union([ReactionTypeSchema, Type.Null()])),
  is_bookmarked: Type.Boolean(),
});

export const CalendarResponseSchema = Type.Object({
  feed_slug: Type.String(),
  view_start: Type.String(),
  view_end: Type.String(),
  occurrences: Type.Array(CalendarOccurrenceSchema),
  unscheduled_events: Type.Array(UnscheduledEventSchema),
});

export const MapPinSchema = Type.Object({
  id: Type.Number(),
  entity_type: EntityTypeSchema,
  title: Type.String(),
  summary: Type.Union([Type.String(), Type.Null()]),
  url: Type.String(),
  image_url: Type.Union([Type.String(), Type.Null()]),
  lat: Type.Number(),
  lng: Type.Number(),
  approx_location: Type.Boolean(),
  location_name: Type.Union([Type.String(), Type.Null()]),
  location_address: Type.Union([Type.String(), Type.Null()]),
  distance_miles: Type.Union([Type.Number(), Type.Null()]),
  starts_at: Type.Union([Type.String(), Type.Null()]),
  price: Type.Union([Type.Number(), Type.Null()]),
  is_free: Type.Boolean(),
  tags: Type.Array(Type.String()),
  probability: Type.Number(),
});

export const MapResponseSchema = Type.Object({
  feed_slug: Type.String(),
  center_name: Type.Union([Type.String(), Type.Null()]),
  center_lat: Type.Union([Type.Number(), Type.Null()]),
  center_lng: Type.Union([Type.Number(), Type.Null()]),
  radius_miles: Type.Union([Type.Number(), Type.Null()]),
  pins: Type.Array(MapPinSchema),
});

export const ReactBodySchema = Type.Object({
  reaction: ReactionInputSchema,
});

export const ReactResponseSchema = Type.Object({
  ok: Type.Boolean(),
  feed_slug: Type.String(),
  item_id: Type.Number(),
  reaction: Type.Union([ReactionTypeSchema, Type.Null()]),
  is_dismissed: Type.Boolean(),
  prototypes_replayed: Type.Boolean(),
});

export const BookmarkItemSchema = Type.Object({
  item_id: Type.Number(),
  folder: Type.String(),
  note: Type.Union([Type.String(), Type.Null()]),
  created_at: Type.String(),
  entity_type: EntityTypeSchema,
  title: Type.String(),
  summary: Type.Union([Type.String(), Type.Null()]),
  url: Type.String(),
  image_url: Type.Union([Type.String(), Type.Null()]),
  starts_at: Type.Union([Type.String(), Type.Null()]),
  location_name: Type.Union([Type.String(), Type.Null()]),
  price: Type.Union([Type.Number(), Type.Null()]),
  is_free: Type.Boolean(),
  tags: Type.Array(Type.String()),
  attributes: Type.Record(Type.String(), Type.Any()),
});

export const UpsertBookmarkBodySchema = Type.Object({
  item_id: Type.Integer({ minimum: 1 }),
  folder: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  note: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
});

export const PatchBookmarkBodySchema = Type.Object({
  folder: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  note: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
});

export const TagSchema = Type.Object({
  slug: Type.String(),
  name: Type.String(),
  definition: Type.String(),
  has_embedding: Type.Boolean(),
  item_count: Type.Optional(Type.Number()),
  created_at: Type.String(),
});

export const CreateTagBodySchema = Type.Object({
  slug: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9-]{1,62}$' })),
  name: Type.String({ minLength: 1, maxLength: 100 }),
  definition: Type.String({ minLength: 3, maxLength: 1000 }),
});

export const SourceSchema = Type.Object({
  id: Type.Number(),
  name: Type.String(),
  url: Type.String(),
  source_type: SourceTypeSchema,
  miniflux_feed_id: Type.Union([Type.Number(), Type.Null()]),
  status: SourceStatusSchema,
  is_verified_hub: Type.Boolean(),
  auto_tags: Type.Array(Type.String()),
  timezone_hint: Type.String(),
  region_hint: Type.Union([Type.String(), Type.Null()]),
  default_lat: Type.Union([Type.Number(), Type.Null()]),
  default_lng: Type.Union([Type.Number(), Type.Null()]),
  reject_reason: Type.Union([Type.String(), Type.Null()]),
  consecutive_failures: Type.Number(),
  first_failing_at: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  empty_polls: Type.Number(),
  poll_interval_mins: Type.Union([Type.Number(), Type.Null()]),
  extraction_mode: SourceExtractionModeSchema,
  default_entity_type: SourceDefaultEntityTypeSchema,
  last_polled_at: Type.Union([Type.String(), Type.Null()]),
  created_at: Type.String(),
});

export const CreateSourceTypeInputSchema = Type.Union([
  Type.Literal('auto'),
  SourceTypeSchema,
]);

export const CreateSourceBodySchema = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 140 }),
  url: Type.String({ minLength: 1, maxLength: 1500 }),
  source_type: Type.Optional(CreateSourceTypeInputSchema),
  auto_tags: Type.Optional(Type.Array(Type.String())),
  timezone_hint: Type.Optional(Type.String()),
  region_hint: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  default_lat: Type.Optional(Type.Union([Type.Number({ minimum: -90, maximum: 90 }), Type.Null()])),
  default_lng: Type.Optional(Type.Union([Type.Number({ minimum: -180, maximum: 180 }), Type.Null()])),
  poll_interval_mins: Type.Optional(
    Type.Union([Type.Integer({ minimum: 1, maximum: 10080 }), Type.Null()])
  ),
  extraction_mode: Type.Optional(SourceExtractionModeSchema),
  default_entity_type: Type.Optional(SourceDefaultEntityTypeSchema),
});

export const ImportOpmlResponseSchema = Type.Object({
  accepted: Type.Boolean(),
  job: Type.String(),
  job_id: Type.Optional(Type.String()),
  imported_feeds: Type.Number(),
  total_feeds: Type.Number(),
  message: Type.String(),
});

export const PatchSourceBodySchema = Type.Object({
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 140 })),
  url: Type.Optional(Type.String({ minLength: 1, maxLength: 1500 })),
  status: Type.Optional(SourceStatusSchema),
  reject_reason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  auto_tags: Type.Optional(Type.Array(Type.String())),
  timezone_hint: Type.Optional(Type.String()),
  region_hint: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  default_lat: Type.Optional(Type.Union([Type.Number({ minimum: -90, maximum: 90 }), Type.Null()])),
  default_lng: Type.Optional(Type.Union([Type.Number({ minimum: -180, maximum: 180 }), Type.Null()])),
  poll_interval_mins: Type.Optional(
    Type.Union([Type.Integer({ minimum: 1, maximum: 10080 }), Type.Null()])
  ),
  is_verified_hub: Type.Optional(Type.Boolean()),
  extraction_mode: Type.Optional(SourceExtractionModeSchema),
  default_entity_type: Type.Optional(SourceDefaultEntityTypeSchema),
});

export const JobAckSchema = Type.Object({
  accepted: Type.Boolean(),
  job: Type.String(),
  job_id: Type.Optional(Type.String()),
  message: Type.String(),
});

export const JobSnapshotSchema = Type.Object({
  job_id: Type.String(),
  type: JobTypeSchema,
  lane: JobLaneSchema,
  label: Type.String(),
  current_step: Type.String(),
  target_url: Type.Union([Type.String(), Type.Null()]),
  progress_current: Type.Number(),
  progress_total: Type.Union([Type.Number(), Type.Null()]),
  uses_gpu: Type.Boolean(),
  enqueued_at: Type.String(),
  started_at: Type.Union([Type.String(), Type.Null()]),
  status: JobStatusSchema,
});

export const CompletedJobSnapshotSchema = Type.Object({
  job_id: Type.String(),
  type: JobTypeSchema,
  lane: JobLaneSchema,
  label: Type.String(),
  last_step: Type.String(),
  target_url: Type.Union([Type.String(), Type.Null()]),
  progress_current: Type.Number(),
  progress_total: Type.Union([Type.Number(), Type.Null()]),
  uses_gpu: Type.Boolean(),
  started_at: Type.Union([Type.String(), Type.Null()]),
  finished_at: Type.String(),
  duration_ms: Type.Number(),
  outcome: JobOutcomeSchema,
  summary: Type.String(),
});

export const JobsListResponseSchema = Type.Object({
  active: Type.Array(JobSnapshotSchema),
  queued: Type.Array(JobSnapshotSchema),
  recent: Type.Array(CompletedJobSnapshotSchema),
});

export const CancelJobResponseSchema = Type.Object({
  ok: Type.Boolean(),
  job_id: Type.String(),
  status: Type.Union([
    Type.Literal('cancelling'),
    Type.Literal('cancelled'),
    Type.Literal('not_found'),
  ]),
  message: Type.String(),
});

export const CancelAllJobsResponseSchema = Type.Object({
  ok: Type.Boolean(),
  cancelled_queued: Type.Number(),
  aborted_running: Type.Number(),
  message: Type.String(),
});

export const PipelineStageLogItemSchema = Type.Object({
  id: Type.Number(),
  created_at: Type.String(),
  stage: Type.String(),
  level: Type.String(),
  source_id: Type.Union([Type.Number(), Type.Null()]),
  source_name: Type.Union([Type.String(), Type.Null()]),
  source_url: Type.Union([Type.String(), Type.Null()]),
  items_in: Type.Number(),
  items_out: Type.Number(),
  duration_ms: Type.Union([Type.Number(), Type.Null()]),
  message: Type.String(),
});

export const HealthStageLogsResponseSchema = Type.Object({
  stage: Type.Union([PipelineStageSchema, Type.Null()]),
  logs: Type.Array(PipelineStageLogItemSchema),
});

export const UpdateOperationStateSchema = Type.Union([
  Type.Literal('idle'),
  Type.Literal('running'),
  Type.Literal('succeeded'),
  Type.Literal('failed'),
]);

export const LastUpdateOperationSchema = Type.Object({
  package_name: Type.String(),
  state: UpdateOperationStateSchema,
  from_version: Type.Union([Type.String(), Type.Null()]),
  to_version: Type.Union([Type.String(), Type.Null()]),
  installed_version: Type.Union([Type.String(), Type.Null()]),
  started_at: Type.Union([Type.String(), Type.Null()]),
  finished_at: Type.Union([Type.String(), Type.Null()]),
  message: Type.Union([Type.String(), Type.Null()]),
  log_tail: Type.Union([Type.String(), Type.Null()]),
});

export const PackageUpdateInfoSchema = Type.Object({
  package_name: Type.String(),
  current_version: Type.String(),
  target_version: Type.Union([Type.String(), Type.Null()]),
  update_available: Type.Boolean(),
  deb_managed: Type.Boolean(),
  updater_ready: Type.Boolean(),
  last_operation: Type.Union([LastUpdateOperationSchema, Type.Null()]),
});

export const SystemUpdatesResponseSchema = Type.Object({
  apt_repo_url: Type.String(),
  checked_at: Type.String(),
  check_error: Type.Union([Type.String(), Type.Null()]),
  backend: PackageUpdateInfoSchema,
  catalog: Type.Object({
    paintel_api: Type.Union([Type.String(), Type.Null()]),
    paintel_web: Type.Union([Type.String(), Type.Null()]),
  }),
});

export const ApplyUpdateResponseSchema = Type.Object({
  accepted: Type.Boolean(),
  package_name: Type.String(),
  from_version: Type.String(),
  to_version: Type.Union([Type.String(), Type.Null()]),
  message: Type.String(),
});
