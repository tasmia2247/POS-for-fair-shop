import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import { forbidden } from '../common/errors.js';

/** The authenticated principal resolved for every request (never trusted from the client). */
export class AuthUser {
  id: string;
  username: string;
  name: string;
  roleCode: string;
  isSuperAdmin: boolean;
  permissions: Set<string>;
  allBranches: boolean;
  branchIds: string[];
  sessionId: string;
  ip?: string;
  requestId?: string;

  can(code: string): boolean {
    return this.isSuperAdmin || this.permissions.has(code);
  }
  hasBranch(branchId: string): boolean {
    return this.allBranches || this.branchIds.includes(branchId);
  }
}

/** Throws 403 unless the user holds the permission (BR-015). */
export function assertPermission(user: AuthUser, code: string): void {
  if (!user.can(code)) throw forbidden('PERMISSION_DENIED', `Missing permission: ${code}`);
}

/** Throws 403 unless the user is granted the branch (SRS §8). */
export function assertBranch(user: AuthUser, branchId: string): void {
  if (!user.hasBranch(branchId)) throw forbidden('BRANCH_ACCESS_DENIED', 'You do not have access to this branch');
}

/**
 * Resolves which branches a list/report query may read.
 * Returns null for "all branches" (global scope without a filter), otherwise the allowed ids.
 */
export function branchScope(user: AuthUser, requestedBranchId?: string | null): string[] | null {
  if (requestedBranchId) {
    assertBranch(user, requestedBranchId);
    return [requestedBranchId];
  }
  return user.allBranches ? null : user.branchIds;
}

export const IS_PUBLIC = 'isPublic';
export const PERMISSIONS_ALL = 'permissionsAll';
export const PERMISSIONS_ANY = 'permissionsAny';

/** Route does not require authentication. */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** All listed permissions are required. */
export const Permissions = (...codes: string[]) => SetMetadata(PERMISSIONS_ALL, codes);
/** At least one of the listed permissions is required. */
export const AnyPermission = (...codes: string[]) => SetMetadata(PERMISSIONS_ANY, codes);

export const CurrentUser = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): AuthUser => ctx.switchToHttp().getRequest().user,
);
