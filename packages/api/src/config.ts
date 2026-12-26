export type BuiltinGeocoderProviderName = 'photon' | 'nominatim';

export interface ApiConfig {
  port: number;
  host: string;
  logLevel: string;
  databaseUrl: string;
  apiKey: string;
  ollamaUrl: string;
  ollamaChatModel: string;
  ollamaEmbedModel: string;
  firecrawlUrl: string;
  firecrawlApiKey: string;
  searxngUrl: string;
  minifluxUrl: string;
  minifluxApiKey: string;
  minifluxWebhookSecret: string;
  geocoderProvider: BuiltinGeocoderProviderName;
  geocoderUrl: string;
  geocoderApiKey: string;
  geocoderUserAgent: string;
  nominatimUrl: string;
  nominatimUserAgent: string;
  ntfyUrl: string;
  ntfyTopic: string;
  ntfyToken: string;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  imapUser: string;
  imapPassword: string;
  aptRepoUrl: string;
  enableWorkers: boolean;
}

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const rawProvider = (env.GEOCODER_PROVIDER || 'photon').trim().toLowerCase();
  const geocoderProvider: BuiltinGeocoderProviderName =
    rawProvider === 'nominatim' ? 'nominatim' : 'photon';

  const defaultProviderUrl =
    geocoderProvider === 'nominatim'
      ? env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org'
      : 'https://photon.komoot.io/api';

  const geocoderUrl = (env.GEOCODER_URL || defaultProviderUrl).replace(/\/+$/, '');
  const geocoderUserAgent =
    env.GEOCODER_USER_AGENT || env.NOMINATIM_USER_AGENT || 'paintel/0.1.4';

  return {
    port: Number(env.PORT || 4000),
    host: env.HOST || '0.0.0.0',
    logLevel: env.LOG_LEVEL || 'info',
    databaseUrl:
      env.DATABASE_URL || 'postgresql://paintel_user:CHANGE_ME@127.0.0.1:5432/paintel',
    apiKey: env.PAINTEL_API_KEY || '',
    ollamaUrl: (env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, ''),
    // Use a single configured chat model tag across all tasks to avoid GPU model-swapping
    ollamaChatModel: env.OLLAMA_CHAT_MODEL || 'qwen2.5:14b',
    ollamaEmbedModel: env.OLLAMA_EMBED_MODEL || 'qwen3-embedding',
    firecrawlUrl: (env.FIRECRAWL_URL || 'http://127.0.0.1:3002').replace(/\/+$/, ''),
    firecrawlApiKey: env.FIRECRAWL_API_KEY || '',
    searxngUrl: (env.SEARXNG_URL || 'http://127.0.0.1:8888').replace(/\/+$/, ''),
    minifluxUrl: (env.MINIFLUX_URL || 'http://127.0.0.1:8080').replace(/\/+$/, ''),
    minifluxApiKey: env.MINIFLUX_API_KEY || '',
    minifluxWebhookSecret: env.MINIFLUX_WEBHOOK_SECRET || '',
    geocoderProvider,
    geocoderUrl,
    geocoderApiKey: env.GEOCODER_API_KEY || '',
    geocoderUserAgent,
    nominatimUrl: (
      env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org'
    ).replace(/\/+$/, ''),
    nominatimUserAgent: geocoderUserAgent,
    ntfyUrl: (env.NTFY_URL || '').replace(/\/+$/, ''),
    ntfyTopic: env.NTFY_TOPIC || 'paintel',
    ntfyToken: env.NTFY_TOKEN || '',
    imapHost: (env.IMAP_HOST || 'imap.gmail.com').trim(),
    imapPort: Number(env.IMAP_PORT || 993),
    imapSecure:
      env.IMAP_SECURE === undefined || env.IMAP_SECURE === ''
        ? true
        : env.IMAP_SECURE !== 'false' && env.IMAP_SECURE !== '0',
    imapUser: (env.IMAP_USER || '').trim(),
    imapPassword: (env.IMAP_PASSWORD || '').trim(),
    aptRepoUrl: (env.APT_REPO_URL || '').trim(),
    enableWorkers: env.ENABLE_WORKERS !== 'false',
  };
}
