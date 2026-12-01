import { INestApplication, ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { randomUUID } from 'node:crypto';
import { AllExceptionsFilter } from './common/http-exception.filter.js';
import { env } from './config/env.js';

export const API_PREFIX = '/api/v1';

/** What the API says about itself at `/` and at the prefix root. Deliberately nothing sensitive. */
const API_INDEX = {
  name: 'Ananta Fair Price Shop API',
  status: 'running',
  api: API_PREFIX,
  health: `${API_PREFIX}/health`,
};

/** Shared HTTP configuration used by both the server bootstrap and the API tests. */
export function configureApp(app: INestApplication) {
  const cfg = env();
  app.setGlobalPrefix(API_PREFIX.slice(1));
  app.use(helmet());
  app.use(cookieParser());
  app.use((req: Request & { requestId?: string }, res: Response, next: NextFunction) => {
    const incoming = req.headers['x-request-id'];
    req.requestId = typeof incoming === 'string' && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    next();
  });
  app.enableCors({
    origin: cfg.webOrigin.split(',').map((o) => o.trim()),
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-Request-Id'],
    exposedHeaders: ['Content-Disposition', 'X-Request-Id'],
  });
  // Every route lives under API_PREFIX. Without this, `/` and any other path outside the
  // prefix fall through to Express's default HTML "Cannot GET /" page, which looks like a
  // broken server. Instead: a small index at the root, and the standard JSON error object
  // (TDS §10.2) for everything else that cannot exist.
  app.use((req: Request & { requestId?: string }, res: Response, next: NextFunction) => {
    const path = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
    if (path === '/' || path === API_PREFIX) {
      if (req.method === 'GET' || req.method === 'HEAD') return res.json(API_INDEX);
    } else if (path.startsWith(`${API_PREFIX}/`)) {
      return next();
    }
    res.status(404).json({ code: 'NOT_FOUND', message: `Cannot ${req.method} ${req.path}`, requestId: req.requestId });
  });
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
}
