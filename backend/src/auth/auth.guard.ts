import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { forbidden, unauthorized } from '../common/errors.js';
import { AuthUser, IS_PUBLIC, PERMISSIONS_ALL, PERMISSIONS_ANY } from './auth-user.js';
import { AuthService } from './auth.service.js';

export const ACCESS_COOKIE = 'afps_access';
export const REFRESH_COOKIE = 'afps_refresh';
export const CSRF_COOKIE = 'afps_csrf';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Global guard: authenticates every non-public route, then enforces the permission
 * metadata declared on the handler. Frontend visibility is never treated as security.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = context.switchToHttp().getRequest<Request & { user?: AuthUser; requestId?: string }>();
    const header = req.headers.authorization;
    const bearer = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    const cookieToken: string | undefined = req.cookies?.[ACCESS_COOKIE];
    const token = bearer ?? cookieToken;
    if (!token) throw unauthorized('UNAUTHENTICATED', 'Authentication required');

    // Cookie-authenticated state changes must carry the double-submit CSRF token.
    if (!bearer && !SAFE_METHODS.has(req.method)) {
      const sent = req.headers['x-csrf-token'];
      const expected: string | undefined = req.cookies?.[CSRF_COOKIE];
      if (!expected || typeof sent !== 'string' || sent !== expected) {
        throw forbidden('CSRF_REJECTED', 'Missing or invalid CSRF token');
      }
    }

    const payload = this.auth.verifyAccessToken(token);
    if (!payload) throw unauthorized('TOKEN_EXPIRED', 'Access token expired or invalid');
    const user = await this.auth.loadAuthUser(payload.sub, payload.sid);
    if (!user) throw unauthorized('UNAUTHENTICATED', 'Session is no longer valid');
    user.ip = req.ip;
    user.requestId = req.requestId;
    req.user = user;

    const all = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_ALL, targets) ?? [];
    const any = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_ANY, targets) ?? [];
    const missing = all.filter((code) => !user.can(code));
    if (missing.length > 0) throw forbidden('PERMISSION_DENIED', `Missing permission: ${missing.join(', ')}`);
    if (any.length > 0 && !any.some((code) => user.can(code))) {
      throw forbidden('PERMISSION_DENIED', `Requires one of: ${any.join(', ')}`);
    }
    return true;
  }
}
