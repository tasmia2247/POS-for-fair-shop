import { deniedFor } from '../roles-permissions/permission-catalog.js';
import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'node:crypto';
import { DataSource, IsNull } from 'typeorm';
import { badRequest, unauthorized } from '../common/errors.js';
import { env } from '../config/env.js';
import { AuditService } from '../core/core.services.js';
import { Branch } from '../organizations/entities.js';
import { User, UserBranch, UserSession } from '../users/entities.js';
import { AuthUser } from './auth-user.js';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
}
interface RequestMeta {
  ip?: string;
  userAgent?: string;
  requestId?: string;
}

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
// Hash compared against when the username is unknown, so response time does not reveal valid usernames.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 4);

export function assertPasswordPolicy(password: string) {
  if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    throw badRequest('WEAK_PASSWORD', 'Password must be at least 8 characters and contain letters and numbers');
  }
}
export const hashPassword = (password: string) => bcrypt.hash(password, env().bcryptRounds);

@Injectable()
export class AuthService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly jwt: JwtService,
    private readonly audit: AuditService,
  ) {}

  async login(username: string, password: string, meta: RequestMeta) {
    const cfg = env();
    const users = this.dataSource.getRepository(User);
    const user = await users
      .createQueryBuilder('u')
      .addSelect('u.passwordHash')
      .leftJoinAndSelect('u.role', 'r')
      .where('LOWER(u.username) = LOWER(:username)', { username })
      .getOne();

    const invalid = unauthorized('INVALID_CREDENTIALS', 'Invalid username or password');
    if (!user) {
      await bcrypt.compare(password, DUMMY_HASH);
      throw invalid;
    }
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw unauthorized('ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.');
    }
    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok || user.status !== 'ACTIVE') {
      if (!ok) {
        const failed = user.failedLoginCount + 1;
        const lock = failed >= cfg.loginMaxAttempts;
        await users.update(user.id, {
          failedLoginCount: lock ? 0 : failed,
          lockedUntil: lock ? new Date(Date.now() + cfg.loginLockMinutes * 60_000) : null,
        });
        await this.audit.log(null, null, {
          action: lock ? 'LOGIN_LOCKED' : 'LOGIN_FAILED',
          module: 'auth',
          entityType: 'user',
          entityId: user.id,
          reference: user.username,
          remarks: meta.ip ?? null,
        });
      }
      throw invalid;
    }

    const refreshToken = randomBytes(48).toString('base64url');
    const session = await this.dataSource.getRepository(UserSession).save({
      userId: user.id,
      refreshTokenHash: sha256(refreshToken),
      expiresAt: new Date(Date.now() + cfg.refreshTokenTtlDays * 86_400_000),
      ip: meta.ip ?? null,
      userAgent: meta.userAgent?.slice(0, 300) ?? null,
      lastUsedAt: new Date(),
    });
    await users.update(user.id, { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() });
    const authUser = (await this.loadAuthUser(user.id, session.id))!;
    authUser.ip = meta.ip;
    authUser.requestId = meta.requestId;
    await this.audit.log(null, authUser, { action: 'LOGIN', module: 'auth', entityType: 'user', entityId: user.id });
    return { tokens: this.issue(user.id, session.id, refreshToken), profile: await this.profile(authUser) };
  }

  /** Rotates the refresh token: the old one stops working as soon as it is used. */
  async refresh(refreshToken: string | undefined) {
    if (!refreshToken) throw unauthorized('UNAUTHENTICATED', 'Session expired');
    const sessions = this.dataSource.getRepository(UserSession);
    const session = await sessions.findOne({ where: { refreshTokenHash: sha256(refreshToken), revokedAt: IsNull() } });
    if (!session || session.expiresAt <= new Date()) throw unauthorized('UNAUTHENTICATED', 'Session expired');
    const authUser = await this.loadAuthUser(session.userId, session.id);
    if (!authUser) throw unauthorized('UNAUTHENTICATED', 'Session expired');
    const next = randomBytes(48).toString('base64url');
    await sessions.update(session.id, { refreshTokenHash: sha256(next), lastUsedAt: new Date() });
    return { tokens: this.issue(session.userId, session.id, next), profile: await this.profile(authUser) };
  }

  async logout(user: AuthUser) {
    await this.dataSource.getRepository(UserSession).update(user.sessionId, { revokedAt: new Date() });
    await this.audit.log(null, user, { action: 'LOGOUT', module: 'auth', entityType: 'user', entityId: user.id });
  }

  async changePassword(user: AuthUser, currentPassword: string, newPassword: string) {
    assertPasswordPolicy(newPassword);
    const users = this.dataSource.getRepository(User);
    const row = await users.createQueryBuilder('u').addSelect('u.passwordHash').where('u.id = :id', { id: user.id }).getOneOrFail();
    if (!(await bcrypt.compare(currentPassword, row.passwordHash))) {
      throw badRequest('INVALID_CURRENT_PASSWORD', 'Current password is incorrect');
    }
    await this.dataSource.transaction(async (m) => {
      await m.update(User, user.id, { passwordHash: await hashPassword(newPassword), passwordChangedAt: new Date() });
      // Every other session is signed out.
      await m
        .createQueryBuilder()
        .update(UserSession)
        .set({ revokedAt: new Date() })
        .where('user_id = :uid AND id <> :sid AND revoked_at IS NULL', { uid: user.id, sid: user.sessionId })
        .execute();
      await this.audit.log(m, user, { action: 'PASSWORD_CHANGED', module: 'auth', entityType: 'user', entityId: user.id });
    });
  }

  /** Revokes all sessions of a user (password reset, deactivation, role change). */
  async revokeUserSessions(userId: string, manager = this.dataSource.manager) {
    await manager
      .createQueryBuilder()
      .update(UserSession)
      .set({ revokedAt: new Date() })
      .where('user_id = :userId AND revoked_at IS NULL', { userId })
      .execute();
  }

  verifyAccessToken(token: string): { sub: string; sid: string } | null {
    try {
      return this.jwt.verify<{ sub: string; sid: string }>(token);
    } catch {
      return null;
    }
  }

  /** Loads identity, permissions and branch grants fresh from the database for each request. */
  async loadAuthUser(userId: string, sessionId: string): Promise<AuthUser | null> {
    const rows: {
      id: string;
      username: string;
      name: string;
      all_branches: boolean;
      role_code: string;
      permissions: string[] | null;
      branch_ids: string[] | null;
    }[] = await this.dataSource.query(
      `SELECT u.id, u.username, u.name, u.all_branches, r.code AS role_code,
              (SELECT array_agg(p.code) FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
                WHERE rp.role_id = u.role_id) AS permissions,
              (SELECT array_agg(ub.branch_id::text) FROM user_branches ub JOIN branches b ON b.id = ub.branch_id
                WHERE ub.user_id = u.id AND b.status = 'ACTIVE') AS branch_ids
         FROM users u
         JOIN roles r ON r.id = u.role_id
         JOIN user_sessions s ON s.user_id = u.id
        WHERE u.id = $1 AND s.id = $2 AND u.status = 'ACTIVE'
          AND s.revoked_at IS NULL AND s.expires_at > now()`,
      [userId, sessionId],
    );
    const r = rows[0];
    if (!r) return null;
    const user = new AuthUser();
    user.id = r.id;
    user.username = r.username;
    user.name = r.name;
    user.roleCode = r.role_code;
    user.isSuperAdmin = r.role_code === 'SUPER_ADMIN';
    // Role-level denials are applied here, so a stray grant in the database can never be used.
    const denied = deniedFor(r.role_code);
    user.permissions = new Set((r.permissions ?? []).filter((code) => !denied.has(code)));
    user.allBranches = user.isSuperAdmin || r.all_branches;
    user.branchIds = r.branch_ids ?? [];
    user.sessionId = sessionId;
    return user;
  }

  async profile(user: AuthUser) {
    const qb = this.dataSource.getRepository(Branch).createQueryBuilder('b').where(`b.status = 'ACTIVE'`).orderBy('b.code');
    if (!user.allBranches) {
      qb.innerJoin(UserBranch, 'ub', 'ub.branch_id = b.id AND ub.user_id = :uid', { uid: user.id });
    }
    const branches = await qb.getMany();
    return {
      user: { id: user.id, username: user.username, name: user.name, role: user.roleCode },
      isSuperAdmin: user.isSuperAdmin,
      allBranches: user.allBranches,
      permissions: [...user.permissions].sort(),
      branches: branches.map((b) => ({ id: b.id, code: b.code, name: b.name, branchType: b.branchType, timezone: b.timezone })),
    };
  }

  private issue(userId: string, sessionId: string, refreshToken: string): TokenPair {
    return {
      accessToken: this.jwt.sign({ sub: userId, sid: sessionId }),
      refreshToken,
      csrfToken: randomBytes(24).toString('base64url'),
    };
  }
}
