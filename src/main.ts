import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { json, urlencoded } from 'express';
import { join } from 'path';
import { AppModule } from './app.module';

async function bootstrap() {
  // rawBody: true is required so payment webhooks (Paystack / Stripe) can
  // verify HMAC signatures against the exact raw request payload.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });

  // Trust the first reverse proxy hop (Nginx, Cloudflare, Render, Railway)
  // so rate-limiting uses the real client IP from X-Forwarded-For.
  app.set('trust proxy', 1);

  // Security headers (HSTS, X-Frame-Options, X-Content-Type-Options, etc.)
  // Allow cross-origin resource loading for public image assets (avatars, etc.).
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  // Enable CORS: allow configured origins in production, or reflect origin in dev.
  // Strip wrapping quotes and trailing slashes so Render env values always match browser Origin headers.
  const corsOrigins = (process.env.CORS_ORIGINS ?? '')
    .replace(/^['"]|['"]$/g, '')
    .split(',')
    .map((origin) => origin.trim().replace(/^['"]|['"]$/g, '').replace(/\/+$/, ''))
    .filter(Boolean);

  app.enableCors({
    origin:
      corsOrigins.length > 0
        ? corsOrigins
        : process.env.NODE_ENV === 'production'
          ? false
          : true,
    credentials: true,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // All routes will be prefixed with /api/v1
  // e.g. GET /api/v1/users, POST /api/v1/auth/login
  app.setGlobalPrefix('api/v1');

  // Serve only public uploaded subdirectories as static assets.
  // Sensitive uploads (such as ./uploads/kyc) are intentionally NOT served publicly.
  for (const folder of ['avatars', 'work-samples', 'bookings']) {
    app.useStaticAssets(join(process.cwd(), 'uploads', folder), {
      prefix: `/uploads/${folder}`,
    });
  }

  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  console.log(`FixConnect API running on http://localhost:${port}/api/v1`);
  console.log(
    `CORS origins: ${corsOrigins.length > 0 ? corsOrigins.join(', ') : process.env.NODE_ENV === 'production' ? '(none — set CORS_ORIGINS!)' : '(all dev origins)'}`,
  );
}
bootstrap();
