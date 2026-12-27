const env = process.env;
const num = (name, fallback) => (env[name] ? Number(env[name]) : fallback);

export const config = {
  port: num('PORT', 3000),
  databaseUrl: env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/tomato',
  redisUrl: env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: env.JWT_SECRET || (env.NODE_ENV === 'production' ? null : 'dev-secret'),
  webhookSecret: env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  evalHooks: env.EVAL_HOOKS === 'true',
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,
  offerTtlMs: num('OFFER_TTL_MS', 30_000),
  retryMs: num('DISPATCH_RETRY_MS', 2_000),
  reofferAfterMs: num('REOFFER_AFTER_MS', 90_000),
  offlineMs: num('OFFLINE_MS', 60_000),
  radiusKm: num('DISPATCH_RADIUS_KM', 5),
  llm: {
    apiKey: env.LLM_API_KEY,
    baseUrl: env.LLM_BASE_URL || 'https://api.groq.com/openai/v1',
    model: env.LLM_MODEL || 'openai/gpt-oss-20b',
  },
};

if (!config.jwtSecret) throw new Error('JWT_SECRET is required in production');
