import { Body, Controller, Get, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import { ArrayUnique, IsArray, IsString } from 'class-validator';
import { DataSource } from 'typeorm';
import { AuthUser, CurrentUser, Permissions } from '../auth/auth-user.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { AuditService } from '../core/core.services.js';
import { Permission, Role, RolePermission } from '../users/entities.js';
import { deniedFor, PERMISSION_CODES, PERMISSIONS } from './permission-catalog.js';

class SetRolePermissionsDto {
  @IsArray() @ArrayUnique() @IsString({ each: true }) permissionCodes: string[];
}

@Controller()
export class RolesController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  /** Permission catalog grouped by module, for the permission matrix UI. */
  @Get('permissions') @Permissions('roles.view')
  permissions() {
    const modules = new Map<string, { module: string; label: string; permissions: { code: string; action: string; description: string }[] }>();
    for (const p of PERMISSIONS) {
      if (!modules.has(p.module)) modules.set(p.module, { module: p.module, label: p.moduleLabel, permissions: [] });
      modules.get(p.module)!.permissions.push({ code: p.code, action: p.action, description: p.description });
    }
    return [...modules.values()];
  }

  @Get('roles') @Permissions('roles.view')
  async roles() {
    const roles = await this.dataSource.getRepository(Role).find({ order: { name: 'ASC' } });
    const rows: { role_id: string; code: string }[] = await this.dataSource.query(
      `SELECT rp.role_id, p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id`,
    );
    return roles.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      description: r.description,
      // Super Admin implicitly holds every permission and is not editable.
      permissionCodes: r.code === 'SUPER_ADMIN'
        ? PERMISSIONS.map((p) => p.code)
        : rows.filter((x) => x.role_id === r.id && !deniedFor(r.code).has(x.code)).map((x) => x.code).sort(),
      // Permissions this role can never be given (shown locked in the matrix).
      deniedCodes: [...deniedFor(r.code)].sort(),
      editable: r.code !== 'SUPER_ADMIN',
    }));
  }

  @Put('roles/:id/permissions') @Permissions('roles.manage')
  async setPermissions(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SetRolePermissionsDto) {
    const unknown = dto.permissionCodes.filter((c) => !PERMISSION_CODES.has(c));
    if (unknown.length) throw badRequest('UNKNOWN_PERMISSION', `Unknown permission codes: ${unknown.join(', ')}`);
    return this.dataSource.transaction(async (m) => {
      const role = await m.findOne(Role, { where: { id } });
      if (!role) throw notFound('Role');
      if (role.code === 'SUPER_ADMIN') throw conflict('ROLE_NOT_EDITABLE', 'Super Admin always has every permission');
      const notAllowed = dto.permissionCodes.filter((c) => deniedFor(role.code).has(c));
      if (notAllowed.length) {
        throw conflict('PERMISSION_NOT_ALLOWED', `The ${role.name} role cannot be given cashbook or cash-reconciliation permissions: ${notAllowed.join(', ')}`, { notAllowed });
      }
      const before: { code: string }[] = await m.query(
        `SELECT p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = $1 ORDER BY p.code`,
        [id],
      );
      await m.delete(RolePermission, { roleId: id });
      if (dto.permissionCodes.length) {
        const perms = await m.find(Permission);
        const byCode = new Map(perms.map((p) => [p.code, p.id]));
        await m.insert(RolePermission, dto.permissionCodes.map((c) => ({ roleId: id, permissionId: byCode.get(c)! })));
      }
      const beforeCodes = before.map((b) => b.code);
      const after = [...dto.permissionCodes].sort();
      await this.audit.log(m, user, {
        action: 'ROLE_PERMISSIONS_CHANGED', module: 'roles', entityType: 'role', entityId: id, reference: role.code,
        before: { removed: beforeCodes.filter((c) => !after.includes(c)) },
        after: { added: after.filter((c) => !beforeCodes.includes(c)), total: after.length },
      });
      return { id, permissionCodes: after };
    });
  }
}
