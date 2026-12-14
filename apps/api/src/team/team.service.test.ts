import { describe, expect, it, vi } from "vitest";
import { PERMISSIONS, ROLE_PERMISSIONS } from "@vmp/shared";
import type { AuthContext } from "../common/auth";
import { TeamService } from "./team.service";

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
      findMany: vi.fn(async () => roles),
      findFirst: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: { name: string; permissions: { create: { permissionId: string }[] } } }) => {
        created.push(data);
        return role(data.name, data.permissions.create.map((item) => item.permissionId));
      }),
    },
    userRole: { count: vi.fn(async () => 0) },
    permission: {
      findMany: vi.fn(async () => []),
      create: vi.fn(async ({ data }: { data: { key: string } }) => ({ id: data.key, key: data.key })),
    },
    auditLog: { create: vi.fn(async () => undefined) },
  };
  const tenant = { transaction: async (_org: string, fn: (t: typeof tx) => unknown) => fn(tx) };
  const audit = { record: vi.fn(async () => undefined) };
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

describe("team roles hierarchy", () => {
  it("shows the administrator every role except the contractor role", async () => {
    const { svc } = service(roles);
    const result = await svc.listRoles(admin);
    expect(result.data.map((item) => item.name).sort()).toEqual(["Big role", "Form editor", "ORG_ADMIN", "REVIEWER"]);
  });

  it("hides the administrator role and roles above their own from a delegated manager", async () => {
    const { svc } = service(roles);
    const manager = actor(["Manager"], [PERMISSIONS.usersManage, PERMISSIONS.formsRead, PERMISSIONS.formsWrite]);
    const result = await svc.listRoles(manager);
    expect(result.data.map((item) => item.name)).toEqual(["Form editor"]);
  });

  it("refuses to hand out access the manager does not hold", async () => {
    const { svc } = service(roles);
    const manager = actor(["Manager"], [PERMISSIONS.usersManage, PERMISSIONS.formsRead]);
    await expect(svc.createRole(manager, { name: "Sneaky", permissions: [PERMISSIONS.settingsManage] })).rejects.toThrow(/access that you have/);
  });

  it("adds the permissions a chosen permission depends on", async () => {
    const { svc, created } = service(roles);
    await svc.createRole(admin, { name: "Publisher", permissions: [PERMISSIONS.formsPublish] });
    const stored = (created[0] as { permissions: { create: { permissionId: string }[] } }).permissions.create.map((item) => item.permissionId);
    expect(stored).toEqual(expect.arrayContaining([PERMISSIONS.formsRead, PERMISSIONS.formsWrite, PERMISSIONS.formsPublish]));
  });

  it("rejects reserved role names", async () => {
    const { svc } = service(roles);
    await expect(svc.createRole(admin, { name: "org_admin", permissions: [PERMISSIONS.formsRead] })).rejects.toThrow(/reserved/);
  });
});
