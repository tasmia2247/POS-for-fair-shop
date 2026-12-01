import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createServer } from 'node:http';
import { AppModule } from './app.module.js';
import { API_PREFIX, configureApp } from './app.setup.js';
import { env } from './config/env.js';

async function bootstrap() {
  const cfg = env();
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Behind the Next.js proxy / a reverse proxy the client IP arrives in X-Forwarded-For.
  app.set('trust proxy', 'loopback');
  configureApp(app);
  app.enableShutdownHooks();
  await app.listen(cfg.port, cfg.host);

  // "localhost" resolves to the IPv6 loopback (::1) first on Windows and many other
  // systems. When bound to the IPv4 loopback, also answer on ::1 so http://localhost:<port>
  // works without a refused first attempt. Still loopback-only: not reachable from the network.
  if (cfg.host === '127.0.0.1') {
    const ipv6 = createServer(app.getHttpAdapter().getInstance());
    ipv6.once('error', (err: NodeJS.ErrnoException) => logger.warn(`IPv6 loopback not available (${err.code}); serving IPv4 only`));
    ipv6.listen(cfg.port, '::1');
    ipv6.unref(); // never keeps the process alive on its own
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => ipv6.close());
  }
  logger.log(`API listening on http://localhost:${cfg.port}${API_PREFIX} (${cfg.nodeEnv}, bound to ${cfg.host})`);
}
await bootstrap();
