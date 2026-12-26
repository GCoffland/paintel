import { Type, type Static } from '@sinclair/typebox';

export const EntityTypeSchema = Type.Union([
  Type.Literal('event'),
  Type.Literal('personal'),
  Type.Literal('listing'),
  Type.Literal('media'),
  Type.Literal('discussion'),
  Type.Literal('article'),
  Type.Literal('place'),
]);
export type EntityType = Static<typeof EntityTypeSchema>;

export const ENTITY_TYPES: readonly EntityType[] = [
  'event',
  'personal',
  'listing',
  'media',
  'discussion',
  'article',
  'place',
] as const;

export const SourceTypeSchema = Type.Union([
  Type.Literal('scrape'),
  Type.Literal('rss'),
  Type.Literal('ical'),
  Type.Literal('imap'),
]);
export type SourceType = Static<typeof SourceTypeSchema>;

export const SourceStatusSchema = Type.Union([
  Type.Literal('active'),
  Type.Literal('paused'),
  Type.Literal('rejected'),
]);
export type SourceStatus = Static<typeof SourceStatusSchema>;

export const SourceExtractionModeSchema = Type.Union([
  Type.Literal('llm_extract'),
  Type.Literal('fast_rss'),
]);
export type SourceExtractionMode = Static<typeof SourceExtractionModeSchema>;

export const SourceDefaultEntityTypeSchema = Type.Union([
  Type.Literal('article'),
  Type.Literal('media'),
  Type.Literal('discussion'),
  Type.Literal('listing'),
]);
export type SourceDefaultEntityType = Static<typeof SourceDefaultEntityTypeSchema>;

export const JobLaneSchema = Type.Union([
  Type.Literal('io'),
  Type.Literal('gpu'),
]);
export type JobLane = Static<typeof JobLaneSchema>;

export const ReactionTypeSchema = Type.Union([
  Type.Literal('veto'),
  Type.Literal('dislike'),
  Type.Literal('nudge'),
  Type.Literal('like'),
  Type.Literal('love'),
]);
export type ReactionType = Static<typeof ReactionTypeSchema>;

export const ReactionInputSchema = Type.Union([
  ReactionTypeSchema,
  Type.Literal('dismiss'),
  Type.Literal('clear'),
]);
export type ReactionInput = Static<typeof ReactionInputSchema>;

export const FeedStreamFilterSchema = Type.Union([
  Type.Literal('unseen'),
  Type.Literal('liked'),
  Type.Literal('all'),
]);
export type FeedStreamFilter = Static<typeof FeedStreamFilterSchema>;

export const CustomRuleModeSchema = Type.Union([
  Type.Literal('strict'),
  Type.Literal('permissive'),
]);
export type CustomRuleMode = Static<typeof CustomRuleModeSchema>;

export const CustomRuleSchema = Type.Object({
  rule_hash: Type.String(),
  prompt: Type.String({ minLength: 1 }),
  mode: CustomRuleModeSchema,
});
export type CustomRule = Static<typeof CustomRuleSchema>;

export const PipelineStageSchema = Type.Union([
  Type.Literal('scout'),
  Type.Literal('scrape'),
  Type.Literal('miniflux'),
  Type.Literal('ical'),
  Type.Literal('imap'),
  Type.Literal('one_hop'),
  Type.Literal('extract'),
  Type.Literal('geocode'),
  Type.Literal('image_hash'),
  Type.Literal('embed'),
  Type.Literal('rules'),
  Type.Literal('alerts'),
  Type.Literal('sync'),
  Type.Literal('gc'),
]);
export type PipelineStage = Static<typeof PipelineStageSchema>;

export const JobTypeSchema = Type.Union([
  Type.Literal('scout'),
  Type.Literal('poll_all'),
  Type.Literal('poll_source'),
  Type.Literal('miniflux'),
  Type.Literal('reconcile'),
  Type.Literal('rules'),
  Type.Literal('tag_backfill'),
  Type.Literal('gc'),
]);
export type JobType = Static<typeof JobTypeSchema>;

export const JobStatusSchema = Type.Union([
  Type.Literal('running'),
  Type.Literal('queued'),
  Type.Literal('cancelling'),
]);
export type JobStatus = Static<typeof JobStatusSchema>;

export const JobOutcomeSchema = Type.Union([
  Type.Literal('completed'),
  Type.Literal('cancelled'),
  Type.Literal('failed'),
]);
export type JobOutcome = Static<typeof JobOutcomeSchema>;

export interface ItemAttributes {
  exdates?: string[];
  alternate_urls?: string[];
  approx_location?: boolean;
  previous_price?: number;
  status?: string;
  vibe?: string;
  [key: string]: string | number | boolean | string[] | undefined;
}

export interface ItemRecordShape {
  url: string;
  entity_type: EntityType;
  title: string;
  summary: string | null;
  image_url: string | null;
  published_at: string;
  starts_at: string | null;
  ends_at: string | null;
  is_all_day: boolean;
  timezone: string;
  rrule: string | null;
  rrule_until: string | null;
  location_name: string | null;
  location_address: string | null;
  is_remote: boolean;
  price: number | null;
  is_free: boolean;
  tags: string[];
  attributes: ItemAttributes;
  raw_text: string | null;
  is_leaf_enriched: boolean;
  content_hash?: string;
}

export const GUIDED_ATTRIBUTE_KEYS: Record<EntityType, readonly string[]> = {
  event: ['organizer', 'age_restriction', 'registration_required', 'capacity_limited'],
  personal: ['author_age', 'author_gender', 'seeking_gender', 'intent', 'height', 'hobbies'],
  listing: ['category', 'seller_type', 'condition', 'year', 'make', 'model', 'trim', 'mileage', 'title_status'],
  media: ['vibe'],
  discussion: ['community', 'author'],
  article: ['author', 'publication', 'repo_url', 'license'],
  place: ['place_category', 'hours'],
};

export const SYSTEM_ATTRIBUTE_KEYS = new Set<string>([
  'exdates',
  'alternate_urls',
  'approx_location',
  'previous_price',
  'status',
  'vibe',
]);
