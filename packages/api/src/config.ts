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
  nominatimUrl: string;
  nominatimUserAgent: string;
  ntfyUrl: string;
  ntfyTopic: string;
  ntfyToken: string;
  enableWorkers: boolean;
}

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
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
    nominatimUrl: (
      env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org'
    ).replace(/\/+$/, ''),
    nominatimUserAgent:
      env.NOMINATIM_USER_AGENT || 'paintel/0.1.1',
    ntfyUrl: (env.NTFY_URL || '').replace(/\/+$/, ''),
    ntfyTopic: env.NTFY_TOPIC || 'paintel',
    ntfyToken: env.NTFY_TOKEN || '',
    enableWorkers: env.ENABLE_WORKERS !== 'false',
  };
}
