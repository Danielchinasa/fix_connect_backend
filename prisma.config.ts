import { existsSync } from 'node:fs';
import { config as loadEnv } from 'dotenv';
import { defineConfig, env } from 'prisma/config';

const envFile = process.env.NODE_ENV ? `.env.${process.env.NODE_ENV}` : null;
if (envFile && existsSync(envFile)) {
  loadEnv({ path: envFile });
}
loadEnv({ path: '.env' });

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    url: env('DATABASE_URL'),
  },
});
