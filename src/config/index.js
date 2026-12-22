import 'dotenv/config';

const parsedPort = Number.parseInt(process.env.PORT ?? '3000', 10);

export const config = Object.freeze({
  port: Number.isNaN(parsedPort) ? 3000 : parsedPort,
  nodeEnv: process.env.NODE_ENV ?? 'development',
  databaseUrl:
    process.env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET ?? 'tomato_dev_jwt_secret_change_me',
  webhookSecret: process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  enableEvalHooks: process.env.ENABLE_EVAL_HOOKS === 'true',
  geminiApiKey: process.env.GEMINI_API_KEY ?? '',
  geminiModel: process.env.GEMINI_MODEL ?? 'gemini-2.5-flash',
});

export default config;
