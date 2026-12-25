import type { DbPoolLike } from '../pool.js';
import { BookmarksRepository } from './bookmarks-repo.js';
import { FeedsRepository, mapFeedApiRow, type LoadedFeedWithPrototypes } from './feeds-repo.js';
import { InteractionsRepository } from './interactions-repo.js';
import { ItemsRepository } from './items-repo.js';
import { JobsRepository, type PersistedJobRow } from './jobs-repo.js';
import { LogsRepository, type StageLogRow } from './logs-repo.js';
import { SettingsRepository } from './settings-repo.js';
import { SourcesRepository, mapSourceApiRow, type SourceRow } from './sources-repo.js';
import { TagsRepository } from './tags-repo.js';

export {
  BookmarksRepository,
  FeedsRepository,
  InteractionsRepository,
  ItemsRepository,
  JobsRepository,
  LogsRepository,
  SettingsRepository,
  SourcesRepository,
  TagsRepository,
  mapFeedApiRow,
  mapSourceApiRow,
  type LoadedFeedWithPrototypes,
  type PersistedJobRow,
  type SourceRow,
  type StageLogRow,
};

export interface Repositories {
  readonly settings: SettingsRepository;
  readonly logs: LogsRepository;
  readonly jobs: JobsRepository;
  readonly bookmarks: BookmarksRepository;
  readonly tags: TagsRepository;
  readonly sources: SourcesRepository;
  readonly feeds: FeedsRepository;
  readonly items: ItemsRepository;
  readonly interactions: InteractionsRepository;
}

export function createRepositories(pool: DbPoolLike): Repositories {
  return {
    settings: new SettingsRepository(pool),
    logs: new LogsRepository(pool),
    jobs: new JobsRepository(pool),
    bookmarks: new BookmarksRepository(pool),
    tags: new TagsRepository(pool),
    sources: new SourcesRepository(pool),
    feeds: new FeedsRepository(pool),
    items: new ItemsRepository(pool),
    interactions: new InteractionsRepository(pool),
  };
}
