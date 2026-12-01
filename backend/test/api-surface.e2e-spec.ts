import { bootTestApp, TestCtx } from './helpers.js';
import request from 'supertest';

/** What a client sees outside the business routes: root index, health and unknown paths. */
describe('API surface: root index, health and unknown routes', () => {
  let ctx: TestCtx;
  beforeAll(async () => {
    ctx = await bootTestApp();
  });
  afterAll(() => ctx.close());

  const http = () => request(ctx.app.getHttpServer());

  it('answers GET / with a small index instead of an HTML "Cannot GET /" page', async () => {
    const res = await http().get('/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).toEqual({ name: 'Ananta Fair Price Shop API', status: 'running', api: '/api/v1', health: '/api/v1/health' });
    expect((await http().head('/')).status).toBe(200);
  });

  it('serves the same index at the prefix root, with or without a trailing slash', async () => {
    expect((await http().get('/api/v1')).body.health).toBe('/api/v1/health');
    expect((await http().get('/api/v1/')).status).toBe(200);
  });

  it('exposes nothing sensitive in the index or the health check', async () => {
    const index = JSON.stringify((await http().get('/')).body);
    const health = await http().get('/api/v1/health');
    expect(health.status).toBe(200);
    expect(Object.keys(health.body).sort()).toEqual(['schema', 'status', 'time']);
    expect(health.body.schema).toBe('IN_STEP');
    for (const text of [index, JSON.stringify(health.body)]) {
      expect(text).not.toMatch(/password|secret|afps_|postgres|5432|version|node_env|development|test/i);
    }
  });

  it('health tells when the running API is older than the database (not restarted after an update)', async () => {
    // A migration this build does not know has been applied to the database.
    await ctx.ds.query(`INSERT INTO schema_migrations ("timestamp", name) VALUES (9999999999999, 'FutureRelease9999999999999')`);
    try {
      expect((await http().get('/api/v1/health')).body).toMatchObject({ status: 'ok', schema: 'DATABASE_AHEAD' });
    } finally {
      await ctx.ds.query(`DELETE FROM schema_migrations WHERE name = 'FutureRelease9999999999999'`);
    }
    expect((await http().get('/api/v1/health')).body.schema).toBe('IN_STEP');
  });

  it('returns the standard JSON error object for any path outside the API prefix', async () => {
    for (const path of ['/health', '/favicon.ico', '/api', '/api/v2/sales', '/api/v1x', '/admin']) {
      const res = await http().get(path);
      expect(res.status, path).toBe(404);
      expect(res.headers['content-type'], path).toContain('application/json');
      expect(res.body, path).toMatchObject({ code: 'NOT_FOUND', message: `Cannot GET ${path}` });
      expect(res.body.requestId, path).toBeTruthy();
    }
    const post = await http().post('/').send({});
    expect(post.status).toBe(404);
    expect(post.body).toMatchObject({ code: 'NOT_FOUND', message: 'Cannot POST /' });
  });

  it('still routes real endpoints: unknown API paths are 404 JSON, protected ones require sign-in', async () => {
    const unknown = await http().get('/api/v1/does-not-exist');
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('NOT_FOUND');
    const protectedRoute = await http().get('/api/v1/sales');
    expect(protectedRoute.status).toBe(401);
    expect(protectedRoute.body.code).toBe('UNAUTHENTICATED');
    // The index is public but grants nothing: no cookies, no token.
    const root = await http().get('/');
    expect(root.headers['set-cookie']).toBeUndefined();
  });
});
