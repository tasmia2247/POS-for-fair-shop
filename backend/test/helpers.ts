import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { resetEnvCache } from '../src/config/env.js';
import { Branch } from '../src/organizations/entities.js';
import { Permission, Role, RolePermission, User, UserBranch } from '../src/users/entities.js';

export const TEST_PASSWORD = 'Passw0rd!test';

export interface TestCtx {
  app: INestApplication<App>;
  ds: DataSource;
  branches: Record<string, Branch>;
  close(): Promise<void>;
  /** Creates a user; returns a Bearer token for it. */
  createUser(opts: { username: string; role: 'SUPER_ADMIN' | 'MANAGER' | 'SALESMAN'; branches?: string[]; allBranches?: boolean }): Promise<string>;
  login(username: string, password?: string): Promise<string>;
  /** Replaces the permission set of a role (as Super Admin would do in the UI). */
  setRolePermissions(role: 'MANAGER' | 'SALESMAN', codes: string[]): Promise<void>;
  api(token?: string): {
    get(url: string): request.Test;
    post(url: string, body?: unknown): request.Test;
    patch(url: string, body?: unknown): request.Test;
    put(url: string, body?: unknown): request.Test;
    delete(url: string): request.Test;
  };
}

async function adminQuery(sql: string) {
  const client = new pg.Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    user: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
    database: 'postgres',
  });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** Boots the real application against a private database cloned from the migrated template. */
export async function bootTestApp(): Promise<TestCtx> {
  const dbName = `t_${randomBytes(6).toString('hex')}`;
  await adminQuery(`CREATE DATABASE "${dbName}" TEMPLATE "${process.env.TEST_TEMPLATE_DB}"`);
  process.env.DB_NAME = dbName;
  resetEnvCache();

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication<INestApplication<App>>();
  configureApp(app);
  await app.init();
  const ds = app.get(DataSource);
  const branches = Object.fromEntries((await ds.getRepository(Branch).find()).map((b) => [b.code, b]));
  const prefix = '/api/v1';

  const ctx: TestCtx = {
    app,
    ds,
    branches,
    async close() {
      await app.close();
      // An autovacuum worker may briefly be attached to the database; the test role cannot
      // terminate it ("permission denied to terminate process"), so wait for it to leave.
      for (let attempt = 1; ; attempt++) {
        try {
          await adminQuery(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
          break;
        } catch (err) {
          if (attempt >= 10 || !/terminate process|being accessed by other users/.test((err as Error).message)) throw err;
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    },
    async createUser({ username, role, branches: codes = [], allBranches = false }) {
      const roleRow = await ds.getRepository(Role).findOneByOrFail({ code: role });
      const user = await ds.getRepository(User).save(
        ds.getRepository(User).create({
          username,
          name: username,
          passwordHash: await bcrypt.hash(TEST_PASSWORD, 4),
          roleId: roleRow.id,
          allBranches: allBranches || role === 'SUPER_ADMIN',
          status: 'ACTIVE',
        }),
      );
      for (const code of codes) await ds.getRepository(UserBranch).insert({ userId: user.id, branchId: branches[code].id });
      return ctx.login(username);
    },
    async login(username, password = TEST_PASSWORD) {
      const res = await request(app.getHttpServer()).post(`${prefix}/auth/login`).send({ username, password });
      if (res.status !== 200) throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
      return res.body.accessToken as string;
    },
    async setRolePermissions(role, codes) {
      const roleRow = await ds.getRepository(Role).findOneByOrFail({ code: role });
      await ds.getRepository(RolePermission).delete({ roleId: roleRow.id });
      if (codes.length === 0) return;
      const perms = await ds.getRepository(Permission).find();
      const byCode = new Map(perms.map((p) => [p.code, p.id]));
      await ds.getRepository(RolePermission).insert(
        codes.map((c) => {
          const permissionId = byCode.get(c);
          if (!permissionId) throw new Error(`Unknown permission ${c}`);
          return { roleId: roleRow.id, permissionId };
        }),
      );
    },
    api(token) {
      const http = () => request(app.getHttpServer());
      const auth = (t: request.Test) => (token ? t.set('Authorization', `Bearer ${token}`) : t);
      return {
        get: (url) => auth(http().get(prefix + url)),
        post: (url, body) => auth(http().post(prefix + url)).send((body ?? {}) as object),
        patch: (url, body) => auth(http().patch(prefix + url)).send((body ?? {}) as object),
        put: (url, body) => auth(http().put(prefix + url)).send((body ?? {}) as object),
        delete: (url) => auth(http().delete(prefix + url)),
      };
    },
  };
  return ctx;
}
