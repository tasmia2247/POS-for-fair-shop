import request from 'supertest';
import { UserSession } from '../src/users/entities.js';
import { bootTestApp, TEST_PASSWORD, TestCtx } from './helpers.js';

describe('Authentication & session security', () => {
  let ctx: TestCtx;
  beforeAll(async () => {
    ctx = await bootTestApp();
    await ctx.createUser({ username: 'root', role: 'SUPER_ADMIN' });
    await ctx.createUser({ username: 'sam', role: 'SALESMAN', branches: ['B01'] });
  });
  afterAll(() => ctx.close());

  const http = () => request(ctx.app.getHttpServer());

  it('rejects unauthenticated requests with the standard error object', async () => {
    const res = await ctx.api().get('/auth/me');
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(res.body.requestId).toBeTruthy();
  });

  it('logs in, sets HttpOnly cookies and never returns the password hash', async () => {
    const res = await http().post('/api/v1/auth/login').send({ username: 'sam', password: TEST_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ username: 'sam', role: 'SALESMAN' });
    expect(res.body.branches.map((b: { code: string }) => b.code)).toEqual(['B01']);
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');
    const cookies = res.headers['set-cookie'] as unknown as string[];
    expect(cookies.find((c) => c.startsWith('afps_access='))).toMatch(/HttpOnly/);
    expect(cookies.find((c) => c.startsWith('afps_refresh='))).toMatch(/HttpOnly/);
    expect(cookies.find((c) => c.startsWith('afps_csrf='))).not.toMatch(/HttpOnly/);
  });

  it('rejects a wrong password and unknown users identically', async () => {
    const a = await http().post('/api/v1/auth/login').send({ username: 'sam', password: 'wrong-password1' });
    const b = await http().post('/api/v1/auth/login').send({ username: 'nobody', password: 'wrong-password1' });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body.code).toBe('INVALID_CREDENTIALS');
    expect(b.body.code).toBe('INVALID_CREDENTIALS');
  });

  it('validates DTOs and rejects unknown properties', async () => {
    const res = await http().post('/api/v1/auth/login').send({ username: 'sam', password: TEST_PASSWORD, admin: true });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('requires a CSRF token for cookie-authenticated state changes', async () => {
    const agent = request.agent(ctx.app.getHttpServer());
    const login = await agent.post('/api/v1/auth/login').send({ username: 'sam', password: TEST_PASSWORD });
    const csrf = (login.headers['set-cookie'] as unknown as string[])
      .find((c) => c.startsWith('afps_csrf='))!
      .split(';')[0]
      .split('=')[1];
    expect((await agent.get('/api/v1/auth/me')).status).toBe(200);
    const blocked = await agent.post('/api/v1/auth/logout');
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('CSRF_REJECTED');
    expect((await agent.post('/api/v1/auth/logout').set('X-CSRF-Token', csrf)).status).toBe(200);
    // The session was revoked server-side, so the still-unexpired cookie no longer works.
    expect((await agent.get('/api/v1/auth/me')).status).toBe(401);
  });

  it('rotates refresh tokens and rejects reuse of the old one', async () => {
    const login = await http().post('/api/v1/auth/login').send({ username: 'sam', password: TEST_PASSWORD });
    const refreshCookie = (login.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('afps_refresh='))!.split(';')[0];
    const first = await http().post('/api/v1/auth/refresh').set('Cookie', refreshCookie);
    expect(first.status).toBe(200);
    expect(first.body.accessToken).toBeTruthy();
    const reuse = await http().post('/api/v1/auth/refresh').set('Cookie', refreshCookie);
    expect(reuse.status).toBe(401);
    // A late, stale refresh (e.g. from a second browser tab) must not wipe the cookies
    // that the successful refresh just issued.
    expect(reuse.headers['set-cookie']).toBeUndefined();
    const fresh = (first.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('afps_refresh='))!.split(';')[0];
    expect((await http().post('/api/v1/auth/refresh').set('Cookie', fresh)).status).toBe(200);
  });

  it('invalidates access immediately when the session is revoked', async () => {
    const token = await ctx.login('sam');
    expect((await ctx.api(token).get('/auth/me')).status).toBe(200);
    await ctx.ds.getRepository(UserSession).createQueryBuilder().update().set({ revokedAt: new Date() }).execute();
    expect((await ctx.api(token).get('/auth/me')).status).toBe(401);
  });

  it('locks the account after repeated failed logins', async () => {
    await ctx.createUser({ username: 'lockme', role: 'SALESMAN', branches: ['B01'] });
    for (let i = 0; i < 5; i++) {
      await http().post('/api/v1/auth/login').send({ username: 'lockme', password: 'bad-password-1' });
    }
    const res = await http().post('/api/v1/auth/login').send({ username: 'lockme', password: TEST_PASSWORD });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('ACCOUNT_LOCKED');
  });

  it('changes password with policy enforcement', async () => {
    const token = await ctx.createUser({ username: 'pw', role: 'SALESMAN', branches: ['B01'] });
    const weak = await ctx.api(token).post('/auth/change-password', { currentPassword: TEST_PASSWORD, newPassword: 'allletters' });
    expect(weak.status).toBe(400);
    const wrong = await ctx.api(token).post('/auth/change-password', { currentPassword: 'nope-nope-1', newPassword: 'NewPassw0rd!' });
    expect(wrong.status).toBe(400);
    const ok = await ctx.api(token).post('/auth/change-password', { currentPassword: TEST_PASSWORD, newPassword: 'NewPassw0rd!' });
    expect(ok.status).toBe(200);
    await expect(ctx.login('pw', TEST_PASSWORD)).rejects.toThrow();
    expect(await ctx.login('pw', 'NewPassw0rd!')).toBeTruthy();
  });
});
