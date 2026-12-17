import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Algorithm, hash as argonHash } from "@node-rs/argon2";
import { z } from "zod";
import { ALL_PERMISSIONS, passwordSchema, ROLE_NAMES, withImpliedPermissions } from "@vmp/shared";
import { AuditService } from "../audit/audit.service";
import type { AuthContext } from "../common/auth";
import { TenantService, type Tx } from "../prisma/prisma.service";

const argonOptions = { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 };
const RESERVED_ROLE_NAMES = new Set<string>([ROLE_NAMES.orgAdmin, ROLE_NAMES.reviewer, ROLE_NAMES.vendor, "ADMIN", "ADMINISTRATOR"]);

const roleSchema = z.object({
  name: z.string().trim().min(2, "Give the role a name of at least 2 characters.").max(60, "Role name is too long."),
  description: z.string().trim().max(240, "Description is too long.").default(""),
  permissions: z.array(z.string()).min(1, "Choose at least one permission."),
});

const createMemberSchema = z.object({
  name: z.string().trim().min(2, "Enter the person's name.").max(120),
  email: z.string().trim().toLowerCase().email("Enter a valid email address."),
  roleId: z.string().uuid("Choose a role."),
  password: passwordSchema,
});

const updateMemberSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  roleId: z.string().uuid().optional(),
  status: z.enum(["ACTIVE", "DISABLED"]).optional(),
});

const resetPasswordSchema = z.object({ password: passwordSchema });

type RoleRow = {
  id: string;
  name: string;
  description: string;
  isSystem: boolean;
  organizationId: string | null;
  createdAt: Date;
  permissions: { permission: { key: string } }[];
};

const roleInclude = { permissions: { include: { permission: true } } } as const;

@Injectable()
export class TeamService {
  constructor(
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /* ---------------------------- visibility rules ---------------------------- */

  private isAdmin(user: AuthContext) {
    return user.roles.includes(ROLE_NAMES.orgAdmin);
  }

  /** Only the Administrator can create, edit or delete roles and team accounts. */
  private assertAdmin(user: AuthContext) {
    if (!this.isAdmin(user)) throw new ForbiddenException("Only the Administrator can manage roles and team accounts.");
  }

  private keysOf(role: RoleRow) {
    return role.permissions.map((item) => item.permission.key);
  }

  /**
   * The hierarchy: ORG_ADMIN is the top and sees everything. Everyone else only sees (and can
   * hand out) roles whose permissions are all ones they hold themselves, and never the admin role.
   */
  private canSeeRole(user: AuthContext, role: RoleRow) {
    if (role.name === ROLE_NAMES.vendor) return false;
    if (role.organizationId && role.organizationId !== user.organizationId) return false;
    if (this.isAdmin(user)) return true;
    if (role.name === ROLE_NAMES.orgAdmin) return false;
    const mine = new Set(user.permissions);
    return this.keysOf(role).every((key) => mine.has(key));
  }

  private roleView(user: AuthContext, role: RoleRow, memberCount: number) {
    const holdsIt = user.roles.includes(role.name);
    return {
      id: role.id,
      name: role.name,
      description: role.description,
      isSystem: role.isSystem,
      permissions: this.keysOf(role).sort(),
      memberCount,
      editable: !role.isSystem && !holdsIt && this.canSeeRole(user, role),
      assignable: this.canSeeRole(user, role),
      createdAt: role.createdAt,
    };
  }

  private normalisePermissions(user: AuthContext, requested: string[]) {
    const unknown = requested.filter((key) => !(ALL_PERMISSIONS as string[]).includes(key));
    if (unknown.length) throw new BadRequestException("One of the chosen permissions does not exist.");
    // Managing roles and accounts stays with the Administrator and cannot be handed to a custom role.
    const expanded = withImpliedPermissions(requested.filter((key) => key !== "users.manage"));
    if (!expanded.length) throw new BadRequestException("Choose at least one permission.");
    if (!this.isAdmin(user)) {
      const mine = new Set(user.permissions);
      if (expanded.some((key) => !mine.has(key))) {
        throw new ForbiddenException("You can only give access that you have yourself.");
      }
    }
    return expanded;
  }

  private async permissionRows(tx: Tx, keys: string[]) {
    const existing = await tx.permission.findMany({ where: { key: { in: keys } } });
    const known = new Set(existing.map((item) => item.key));
    for (const key of keys) {
      if (!known.has(key)) existing.push(await tx.permission.create({ data: { key } }));
    }
    return existing;
  }

  private async assertRoleNameFree(tx: Tx, name: string, exceptId?: string) {
    if (RESERVED_ROLE_NAMES.has(name.trim().toUpperCase())) throw new ConflictException("That role name is reserved. Choose another name.");
    const clash = await tx.role.findFirst({
      where: { name: { equals: name, mode: "insensitive" }, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    });
    if (clash) throw new ConflictException("A role with this name already exists.");
  }

  /* --------------------------------- roles --------------------------------- */

  async listRoles(user: AuthContext) {
    this.assertAdmin(user);
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const roles = (await tx.role.findMany({ include: roleInclude, orderBy: { name: "asc" } })) as RoleRow[];
      const visible = roles.filter((role) => this.canSeeRole(user, role));
      const counts = await Promise.all(
        visible.map((role) => tx.userRole.count({ where: { roleId: role.id, user: { organizationId: user.organizationId, vendorId: null } } })),
      );
      const rows = visible.map((role, index) => this.roleView(user, role, counts[index] ?? 0));
      // Highest access first so the hierarchy reads top-down.
      rows.sort((a, b) => b.permissions.length - a.permissions.length || a.name.localeCompare(b.name));
      return { data: rows };
    });
  }

  async createRole(user: AuthContext, body: unknown) {
    this.assertAdmin(user);
    const input = roleSchema.parse(body);
    const permissions = this.normalisePermissions(user, input.permissions);
    return this.tenant.transaction(user.organizationId, async (tx) => {
      await this.assertRoleNameFree(tx, input.name);
      const rows = await this.permissionRows(tx, permissions);
      const role = (await tx.role.create({
        data: {
          name: input.name,
          description: input.description,
          organizationId: user.organizationId,
          createdById: user.id,
          permissions: { create: rows.map((row) => ({ permissionId: row.id })) },
        },
        include: roleInclude,
      })) as RoleRow;
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "role.created",
        resourceType: "role",
        resourceId: role.id,
        newValue: { name: role.name, permissions },
      });
      return { data: this.roleView(user, role, 0) };
    });
  }

  async updateRole(user: AuthContext, id: string, body: unknown) {
    this.assertAdmin(user);
    const input = roleSchema.parse(body);
    const permissions = this.normalisePermissions(user, input.permissions);
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const role = (await tx.role.findUnique({ where: { id }, include: roleInclude })) as RoleRow | null;
      if (!role || !this.canSeeRole(user, role)) throw new NotFoundException("Role not found.");
      if (role.isSystem) throw new ForbiddenException("Built-in roles cannot be changed. Create a custom role instead.");
      if (user.roles.includes(role.name)) throw new ForbiddenException("You cannot change the role you are using. Ask someone above you.");
      await this.assertRoleNameFree(tx, input.name, role.id);
      const rows = await this.permissionRows(tx, permissions);
      await tx.rolePermission.deleteMany({ where: { roleId: role.id } });
      const updated = (await tx.role.update({
        where: { id: role.id },
        data: {
          name: input.name,
          description: input.description,
          permissions: { create: rows.map((row) => ({ permissionId: row.id })) },
        },
        include: roleInclude,
      })) as RoleRow;
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "role.updated",
        resourceType: "role",
        resourceId: role.id,
        previousValue: { name: role.name, permissions: this.keysOf(role).sort() },
        newValue: { name: updated.name, permissions },
      });
      const count = await tx.userRole.count({ where: { roleId: role.id, user: { organizationId: user.organizationId, vendorId: null } } });
      return { data: this.roleView(user, updated, count) };
    });
  }

  async deleteRole(user: AuthContext, id: string) {
    this.assertAdmin(user);
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const role = (await tx.role.findUnique({ where: { id }, include: roleInclude })) as RoleRow | null;
      if (!role || !this.canSeeRole(user, role)) throw new NotFoundException("Role not found.");
      if (role.isSystem) throw new ForbiddenException("Built-in roles cannot be deleted.");
      if (user.roles.includes(role.name)) throw new ForbiddenException("You cannot delete the role you are using.");
      const members = await tx.userRole.count({ where: { roleId: role.id, user: { organizationId: user.organizationId } } });
      if (members) throw new ConflictException(`Move the ${members} account${members === 1 ? "" : "s"} using this role to another role first.`);
      await tx.role.delete({ where: { id: role.id } });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "role.deleted",
        resourceType: "role",
        resourceId: role.id,
        previousValue: { name: role.name, permissions: this.keysOf(role).sort() },
      });
      return { data: { deleted: true } };
    });
  }

  /* --------------------------------- members -------------------------------- */

  private memberView(user: AuthContext, member: MemberRow) {
    const roles = member.roles.map((entry) => entry.role as RoleRow);
    const visible = roles.every((role) => this.canSeeRole(user, role));
    return {
      visible,
      row: {
        id: member.id,
        name: member.name,
        email: member.email,
        status: member.status,
        mustChangePassword: member.mustChangePassword,
        createdAt: member.createdAt,
        isYou: member.id === user.id,
        roles: roles.map((role) => ({ id: role.id, name: role.name })),
        manageable: member.id !== user.id && visible,
      },
    };
  }

  async listMembers(user: AuthContext) {
    this.assertAdmin(user);
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const members = (await tx.user.findMany({
        where: { organizationId: user.organizationId, vendorId: null },
        include: { roles: { include: { role: { include: roleInclude } } } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      })) as unknown as MemberRow[];
      const rows = members.map((member) => this.memberView(user, member)).filter((item) => item.visible).map((item) => item.row);
      return { data: rows };
    });
  }

  private async loadAssignableRole(tx: Tx, user: AuthContext, roleId: string) {
    const role = (await tx.role.findUnique({ where: { id: roleId }, include: roleInclude })) as RoleRow | null;
    if (!role || !this.canSeeRole(user, role)) throw new NotFoundException("Role not found.");
    return role;
  }

  async createMember(user: AuthContext, body: unknown) {
    this.assertAdmin(user);
    const input = createMemberSchema.parse(body);
    const taken = await this.tenant.unscoped((tx) => tx.user.findUnique({ where: { email: input.email }, select: { id: true } }));
    if (taken) throw new ConflictException("An account with this email already exists.");
    const passwordHash = await argonHash(input.password, argonOptions);
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const role = await this.loadAssignableRole(tx, user, input.roleId);
      const created = await tx.user.create({
        data: {
          organizationId: user.organizationId,
          email: input.email,
          name: input.name,
          passwordHash,
          status: "ACTIVE",
          mustChangePassword: true,
          roles: { create: { roleId: role.id } },
        },
        select: { id: true },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "team.member_created",
        resourceType: "user",
        resourceId: created.id,
        newValue: { email: input.email, name: input.name, role: role.name },
      });
      return { data: { id: created.id } };
    });
  }

  private async loadManageableMember(tx: Tx, user: AuthContext, id: string) {
    if (id === user.id) throw new ForbiddenException("You cannot change your own account here.");
    const member = (await tx.user.findFirst({
      where: { id, organizationId: user.organizationId, vendorId: null },
      include: { roles: { include: { role: { include: roleInclude } } } },
    })) as unknown as MemberRow | null;
    if (!member || !this.memberView(user, member).visible) throw new NotFoundException("Account not found.");
    return member;
  }

  async updateMember(user: AuthContext, id: string, body: unknown) {
    this.assertAdmin(user);
    const input = updateMemberSchema.parse(body);
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const member = await this.loadManageableMember(tx, user, id);
      const previous = { name: member.name, status: member.status, roles: member.roles.map((entry) => entry.role.name) };
      let roleName: string | undefined;
      if (input.roleId) {
        const role = await this.loadAssignableRole(tx, user, input.roleId);
        roleName = role.name;
        await tx.userRole.deleteMany({ where: { userId: member.id } });
        await tx.userRole.create({ data: { userId: member.id, roleId: role.id } });
      }
      const data: { name?: string; status?: "ACTIVE" | "DISABLED" } = {};
      if (input.name) data.name = input.name;
      if (input.status) data.status = input.status;
      if (Object.keys(data).length) await tx.user.update({ where: { id: member.id }, data });
      if (input.status === "DISABLED") {
        await tx.session.updateMany({ where: { userId: member.id, revokedAt: null }, data: { revokedAt: new Date() } });
      }
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: input.status ? `team.member_${input.status === "DISABLED" ? "disabled" : "enabled"}` : "team.member_updated",
        resourceType: "user",
        resourceId: member.id,
        previousValue: previous,
        newValue: { name: data.name ?? member.name, status: data.status ?? member.status, role: roleName ?? previous.roles },
      });
      return { data: { id: member.id } };
    });
  }

  async resetMemberPassword(user: AuthContext, id: string, body: unknown) {
    this.assertAdmin(user);
    const input = resetPasswordSchema.parse(body);
    const passwordHash = await argonHash(input.password, argonOptions);
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const member = await this.loadManageableMember(tx, user, id);
      await tx.user.update({ where: { id: member.id }, data: { passwordHash, mustChangePassword: true, status: member.status === "DISABLED" ? "DISABLED" : "ACTIVE" } });
      await tx.session.updateMany({ where: { userId: member.id, revokedAt: null }, data: { revokedAt: new Date() } });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "team.member_password_reset",
        resourceType: "user",
        resourceId: member.id,
        newValue: { email: member.email },
      });
      return { data: { id: member.id } };
    });
  }
}

type MemberRow = {
  id: string;
  name: string;
  email: string;
  status: string;
  mustChangePassword: boolean;
  createdAt: Date;
  roles: { role: RoleRow }[];
};
