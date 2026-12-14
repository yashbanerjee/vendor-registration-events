import assert from "node:assert/strict";
import test from "node:test";
import { PERMISSIONS, ROLE_PERMISSIONS } from "@vmp/shared";
import type { AuthContext } from "../common/auth";
import { TeamService } from "./team.service";

const fn = <T extends (...args: never[]) => unknown>(impl: T) => impl;
const ORG = "00000000-0000-4000-8000-000000000001";

function role(name: string, permissions: string[], extra: Partial<{ isSystem: boolean; organizationId: string | null }> = {}) {
  return {
    id: `role-${name}`,
    name,
    description: "",
    isSystem: extra.isSystem ?? false,
    organizationId: extra.organizationId ?? ORG,
    createdAt: new Date(),
    permissions: permissions.map((key) => ({ permission: { key } })),
  };
}

function actor(roles: string[], permissions: string[]): AuthContext {
  return { id: "me", organizationId: ORG, email: "a@b.c", name: "A", vendorId: null, roles, permissions, sessionId: "s", csrfHash: "", mustChangePassword: false } as AuthContext;
}

function service(roles: ReturnType<typeof role>[]) {
  const created: unknown[] = [];
  const tx = {
    role: {
      findMany: fn(async () => roles),
      findFirst: fn(async () => null),
      create: fn(async ({ data }: { data: { name: string; permissions: { create: { permissionId: string }[] } } }) => {
        created.push(data);
        return role(data.name, data.permissions.create.map((item) => item.permissionId));
      }),
    },
    userRole: { count: fn(async () => 0) },
    permission: {
      findMany: fn(async () => []),
      create: fn(async ({ data }: { data: { key: string } }) => ({ id: data.key, key: data.key })),
    },
    auditLog: { create: fn(async () => undefined) },
  };
  const tenant = { transaction: async (_org: string, fn: (t: typeof tx) => unknown) => fn(tx) };
  const audit = { record: fn(async () => undefined) };
  return { svc: new TeamService(tenant as never, audit as never), created };
}

const admin = actor(["ORG_ADMIN"], ROLE_PERMISSIONS.ORG_ADMIN as string[]);
const roles = [
  role("ORG_ADMIN", ROLE_PERMISSIONS.ORG_ADMIN as string[], { isSystem: true, organizationId: null }),
  role("REVIEWER", ROLE_PERMISSIONS.REVIEWER as string[], { isSystem: true, organizationId: null }),
  role("VENDOR", [], { isSystem: true, organizationId: null }),
  role("Form editor", [PERMISSIONS.formsRead, PERMISSIONS.formsWrite]),
  role("Big role", [PERMISSIONS.formsRead, PERMISSIONS.settingsManage]),
];

test("shows the administrator every role except the contractor role", async () => {
  const { svc } = service(roles);
  const result = await svc.listRoles(admin);
  assert.deepEqual(result.data.map((item) => item.name).sort(), ["Big role", "Form editor", "ORG_ADMIN", "REVIEWER"]);
});

test("only the administrator can open or change roles and accounts", async () => {
  const { svc } = service(roles);
  const manager = actor(["Manager"], [PERMISSIONS.usersManage, PERMISSIONS.formsRead, PERMISSIONS.formsWrite]);
  await assert.rejects(svc.listRoles(manager), /Only the Administrator/);
  await assert.rejects(svc.createRole(manager, { name: "Sneaky", permissions: [PERMISSIONS.formsRead] }), /Only the Administrator/);
  await assert.rejects(svc.listMembers(manager), /Only the Administrator/);
  await assert.rejects(svc.createMember(manager, { name: "X Y", email: "x@y.com", roleId: "00000000-0000-4000-8000-000000000002", password: "Password123" }), /Only the Administrator/);
});

test("a custom role can never include the roles-and-accounts permission", async () => {
  const { svc, created } = service(roles);
  await svc.createRole(admin, { name: "Helper", permissions: [PERMISSIONS.formsRead, PERMISSIONS.usersManage] });
  const stored = (created[0] as { permissions: { create: { permissionId: string }[] } }).permissions.create.map((item) => item.permissionId);
  assert.ok(!stored.includes(PERMISSIONS.usersManage));
});
test("adds the permissions a chosen permission depends on", async () => {
  const { svc, created } = service(roles);
  await svc.createRole(admin, { name: "Publisher", permissions: [PERMISSIONS.formsPublish] });
  const stored = (created[0] as { permissions: { create: { permissionId: string }[] } }).permissions.create.map((item) => item.permissionId);
  for (const key of [PERMISSIONS.formsRead, PERMISSIONS.formsWrite, PERMISSIONS.formsPublish]) assert.ok(stored.includes(key), key);
});

test("rejects reserved role names", async () => {
  const { svc } = service(roles);
  await assert.rejects(svc.createRole(admin, { name: "org_admin", permissions: [PERMISSIONS.formsRead] }), /reserved/);
});