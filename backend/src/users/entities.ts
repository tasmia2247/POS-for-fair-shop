import { Check, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import type { Relation } from 'typeorm';
import { Audited, Bool, Created, Id, Int, Str, Text, Ts, Uuid } from '../database/columns.js';
import { Branch } from '../organizations/entities.js';

export const ROLE_CODES = ['SUPER_ADMIN', 'MANAGER', 'SALESMAN'] as const;
export type RoleCode = (typeof ROLE_CODES)[number];

@Entity('roles')
export class Role {
  @Id() id: string;
  @Index('uq_roles_code', { unique: true }) @Str(30) code: string;
  @Str(80) name: string;
  @Text({ nullable: true }) description: string | null;
}

@Entity('permissions')
export class Permission {
  @Id() id: string;
  /** e.g. sales.create, day_close.reopen */
  @Index('uq_permissions_code', { unique: true }) @Str(80) code: string;
  @Str(40) module: string;
  @Str(40) action: string;
  @Str(200, { nullable: true }) description: string | null;
}

@Entity('role_permissions')
export class RolePermission {
  @PrimaryColumn('uuid') roleId: string;
  @PrimaryColumn('uuid') permissionId: string;
  @ManyToOne(() => Role, { onDelete: 'CASCADE' }) @JoinColumn({ name: 'role_id' }) role?: Relation<Role>;
  @ManyToOne(() => Permission, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'permission_id' })
  permission?: Relation<Permission>;
}

@Entity('users')
@Check('chk_users_status', `status IN ('ACTIVE','INACTIVE')`)
export class User extends Audited {
  @Id() id: string;
  @Str(150) name: string;
  @Index('uq_users_username', { unique: true }) @Str(60) username: string;
  @Str(200, { select: false }) passwordHash: string;
  @Uuid() roleId: string;
  @ManyToOne(() => Role) @JoinColumn({ name: 'role_id' }) role?: Relation<Role>;
  /** Global branch scope (always true for Super Admin). */
  @Bool(false) allBranches: boolean;
  @Str(20, { default: 'ACTIVE' }) status: string;
  @Int({ default: 0 }) failedLoginCount: number;
  @Ts({ nullable: true }) lockedUntil: Date | null;
  @Ts({ nullable: true }) lastLoginAt: Date | null;
  @Ts({ nullable: true }) passwordChangedAt: Date | null;
}

@Entity('user_branches')
export class UserBranch {
  @PrimaryColumn('uuid') userId: string;
  @PrimaryColumn('uuid') branchId: string;
  @ManyToOne(() => User, { onDelete: 'CASCADE' }) @JoinColumn({ name: 'user_id' }) user?: Relation<User>;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
}

/** Server-side session backing the refresh token; revoking it ends access immediately. */
@Entity('user_sessions')
export class UserSession {
  @Id() id: string;
  @Index('idx_user_sessions_user') @Uuid() userId: string;
  @ManyToOne(() => User, { onDelete: 'CASCADE' }) @JoinColumn({ name: 'user_id' }) user?: Relation<User>;
  /** SHA-256 of the opaque refresh token; the token itself is never stored. */
  @Str(64) refreshTokenHash: string;
  @Ts() expiresAt: Date;
  @Ts({ nullable: true }) revokedAt: Date | null;
  @Str(64, { nullable: true }) ip: string | null;
  @Str(300, { nullable: true }) userAgent: string | null;
  @Created() createdAt: Date;
  @Ts({ nullable: true }) lastUsedAt: Date | null;
}
