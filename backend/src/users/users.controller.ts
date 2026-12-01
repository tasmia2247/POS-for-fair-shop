import { Body, Controller, Get, Injectable, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ArrayUnique, IsArray, IsBoolean, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';
import { DataSource, EntityManager, In } from 'typeorm';
import { AuthUser, CurrentUser, Permissions } from '../auth/auth-user.js';
import { assertPasswordPolicy, AuthService, hashPassword } from '../auth/auth.service.js';
import { conflict, forbidden, notFound } from '../common/errors.js';
import { likeTerm, PageQueryDto, toPage } from '../common/pagination.js';
import { trim } from '../common/validators.js';
import { AuditService } from '../core/core.services.js';
import { Branch } from '../organizations/entities.js';
import { Role, ROLE_CODES, User, UserBranch } from './entities.js';

class CreateUserDto {
  @IsString() @MinLength(2) @MaxLength(150) @trim() name: string;
  @IsString() @Matches(/^[a-zA-Z0-9._-]{3,60}$/, { message: 'username may contain letters, digits, dot, dash and underscore (3-60 chars)' })
  username: string;
  @IsString() @MinLength(8) @MaxLength(200) password: string;
  @IsIn(ROLE_CODES) roleCode: string;
  @IsOptional() @IsBoolean() allBranches?: boolean;
  @IsOptional() @IsArray() @ArrayUnique() @IsUUID('all', { each: true }) branchIds?: string[];
}
class UpdateUserDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(150) @trim() name?: string;
  @IsOptional() @IsIn(ROLE_CODES) roleCode?: string;
  @IsOptional() @IsBoolean() allBranches?: boolean;
  @IsOptional() @IsArray() @ArrayUnique() @IsUUID('all', { each: true }) branchIds?: string[];
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: string;
}
class ResetPasswordDto {
  @IsString() @MinLength(8) @MaxLength(200) newPassword: string;
}

@Injectable()
export class UsersService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly auth: AuthService,
  ) {}

  async list(q: PageQueryDto) {
    const qb = this.dataSource.getRepository(User).createQueryBuilder('u').leftJoinAndSelect('u.role', 'r');
    if (q.search) qb.andWhere('(u.username ILIKE :t OR u.name ILIKE :t)', { t: likeTerm(q.search) });
    if (q.status) qb.andWhere('u.status = :s', { s: q.status });
    const [users, total] = await qb.orderBy('u.username').skip((q.page - 1) * q.pageSize).take(q.pageSize).getManyAndCount();
    const grants = users.length
      ? await this.dataSource.getRepository(UserBranch).find({ where: { userId: In(users.map((u) => u.id)) } })
      : [];
    return toPage(
      users.map((u) => this.view(u, grants.filter((g) => g.userId === u.id).map((g) => g.branchId))),
      total,
      q,
    );
  }

  private view(u: User, branchIds: string[]) {
    return {
      id: u.id,
      name: u.name,
      username: u.username,
      roleCode: u.role?.code,
      roleName: u.role?.name,
      allBranches: u.allBranches,
      branchIds,
      status: u.status,
      lastLoginAt: u.lastLoginAt,
      lockedUntil: u.lockedUntil,
      createdAt: u.createdAt,
    };
  }

  private async role(m: EntityManager, code: string) {
    return m.findOneOrFail(Role, { where: { code } });
  }

  /** Only a Super Admin may create, promote to, or modify a Super Admin (no role escalation). */
  private guardEscalation(actor: AuthUser, targetRoleCodes: (string | undefined)[]) {
    if (!actor.isSuperAdmin && targetRoleCodes.includes('SUPER_ADMIN')) {
      throw forbidden('ROLE_ESCALATION', 'Only a Super Admin can manage Super Admin accounts');
    }
  }

  private async setBranches(m: EntityManager, userId: string, branchIds: string[]) {
    if (branchIds.length) {
      const found = await m.count(Branch, { where: { id: In(branchIds) } });
      if (found !== branchIds.length) throw notFound('Branch');
    }
    await m.delete(UserBranch, { userId });
    if (branchIds.length) await m.insert(UserBranch, branchIds.map((branchId) => ({ userId, branchId })));
  }

  async create(actor: AuthUser, dto: CreateUserDto) {
    this.guardEscalation(actor, [dto.roleCode]);
    assertPasswordPolicy(dto.password);
    return this.dataSource.transaction(async (m) => {
      if (await m.createQueryBuilder(User, 'u').where('LOWER(u.username) = LOWER(:n)', { n: dto.username }).getExists()) {
        throw conflict('DUPLICATE', 'Username already exists');
      }
      const role = await this.role(m, dto.roleCode);
      const user = await m.save(
        m.create(User, {
          name: dto.name,
          username: dto.username,
          passwordHash: await hashPassword(dto.password),
          roleId: role.id,
          allBranches: role.code === 'SUPER_ADMIN' ? true : !!dto.allBranches,
          status: 'ACTIVE',
          createdBy: actor.id,
          passwordChangedAt: new Date(),
        }),
      );
      await this.setBranches(m, user.id, dto.branchIds ?? []);
      await this.audit.log(m, actor, {
        action: 'USER_CREATED', module: 'users', entityType: 'user', entityId: user.id, reference: user.username,
        after: { name: user.name, role: role.code, allBranches: user.allBranches, branchIds: dto.branchIds ?? [] },
      });
      return { id: user.id };
    });
  }

  async update(actor: AuthUser, id: string, dto: UpdateUserDto) {
    return this.dataSource.transaction(async (m) => {
      const user = await m.findOne(User, { where: { id }, relations: { role: true } });
      if (!user) throw notFound('User');
      this.guardEscalation(actor, [user.role!.code, dto.roleCode]);
      if (id === actor.id && (dto.status === 'INACTIVE' || (dto.roleCode && dto.roleCode !== user.role!.code))) {
        throw conflict('SELF_MODIFICATION', 'You cannot deactivate yourself or change your own role');
      }
      const before = {
        name: user.name, role: user.role!.code, allBranches: user.allBranches, status: user.status,
        branchIds: (await m.find(UserBranch, { where: { userId: id } })).map((g) => g.branchId).sort(),
      };
      const role = dto.roleCode ? await this.role(m, dto.roleCode) : user.role!;
      const losingSuperAdmin = user.role!.code === 'SUPER_ADMIN' && (role.code !== 'SUPER_ADMIN' || dto.status === 'INACTIVE');
      if (losingSuperAdmin) {
        const others = await m.count(User, { where: { roleId: user.roleId, status: 'ACTIVE' } });
        if (others <= 1) throw conflict('LAST_SUPER_ADMIN', 'At least one active Super Admin must remain');
      }
      await m.update(User, id, {
        name: dto.name ?? user.name,
        roleId: role.id,
        allBranches: role.code === 'SUPER_ADMIN' ? true : (dto.allBranches ?? user.allBranches),
        status: dto.status ?? user.status,
        updatedBy: actor.id,
      });
      if (dto.branchIds) await this.setBranches(m, id, dto.branchIds);
      const after = {
        name: dto.name ?? user.name, role: role.code,
        allBranches: role.code === 'SUPER_ADMIN' ? true : (dto.allBranches ?? user.allBranches),
        status: dto.status ?? user.status,
        branchIds: dto.branchIds ? [...dto.branchIds].sort() : before.branchIds,
      };
      // Access changes take effect immediately: the user must sign in again.
      if (before.role !== after.role || after.status === 'INACTIVE') await this.auth.revokeUserSessions(id, m);
      await this.audit.log(m, actor, {
        action: 'USER_UPDATED', module: 'users', entityType: 'user', entityId: id, reference: user.username, before, after,
      });
      return { id };
    });
  }

  async resetPassword(actor: AuthUser, id: string, newPassword: string) {
    assertPasswordPolicy(newPassword);
    return this.dataSource.transaction(async (m) => {
      const user = await m.findOne(User, { where: { id }, relations: { role: true } });
      if (!user) throw notFound('User');
      this.guardEscalation(actor, [user.role!.code]);
      await m.update(User, id, {
        passwordHash: await hashPassword(newPassword), passwordChangedAt: new Date(),
        failedLoginCount: 0, lockedUntil: null, updatedBy: actor.id,
      });
      await this.auth.revokeUserSessions(id, m);
      await this.audit.log(m, actor, {
        action: 'USER_PASSWORD_RESET', module: 'users', entityType: 'user', entityId: id, reference: user.username,
      });
      return { success: true };
    });
  }
}

@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get() @Permissions('users.view')
  list(@Query() q: PageQueryDto) {
    return this.users.list(q);
  }

  @Post() @Permissions('users.create')
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateUserDto) {
    return this.users.create(user, dto);
  }

  @Patch(':id') @Permissions('users.edit')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateUserDto) {
    if (dto.status === 'INACTIVE' && !user.can('users.delete')) throw forbidden('PERMISSION_DENIED', 'Missing permission: users.delete');
    return this.users.update(user, id, dto);
  }

  @Post(':id/reset-password') @Permissions('users.edit')
  resetPassword(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ResetPasswordDto) {
    return this.users.resetPassword(user, id, dto.newPassword);
  }
}
