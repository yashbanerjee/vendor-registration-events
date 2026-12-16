/**
 * Creates (or refreshes) a hidden demo contractor with 3 stands and one form
 * assignment per stand. Hidden vendors never appear in admin lists/counts.
 *
 *   npx tsx --env-file=.env scripts/create-hidden-demo-contractor.ts
 *
 * Login: demo.multistand@vedha.events / DemoStands@2026
 */
import { Algorithm, hash as argonHash } from "@node-rs/argon2";
import { PrismaClient } from "@prisma/client";
import { replaceVendorStands, syncStandAssignments } from "../src/common/vendor-details";

const prisma = new PrismaClient();

const EMAIL = "demo.multistand@vedha.events";
const PASSWORD = "DemoStands@2026";
const COMPANY = "Demo Multi-Stand Contractor";
const CONTACT = "Demo Contractor";
const PHONE = "+966500000001";
const REFERENCE = "DEMO-3STAND";

const STANDS = [
  { standNumber: "DEMO-A01", sponsorCompanyName: "Sponsor Alpha Co" },
  { standNumber: "DEMO-B02", sponsorCompanyName: "Sponsor Beta Ltd" },
  { standNumber: "DEMO-C03", sponsorCompanyName: "Sponsor Gamma LLC" },
];

const argonOptions = { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 };

async function main() {
  const passwordHash = await argonHash(PASSWORD, argonOptions);

  const result = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

      const org = await tx.organization.findFirst({ orderBy: { createdAt: "asc" } });
      if (!org) throw new Error("No organization found.");

      const exhibition = await tx.exhibition.findFirst({
        where: { organizationId: org.id, status: { not: "ARCHIVED" } },
        orderBy: { createdAt: "desc" },
        select: { id: true, name: true, code: true },
      });
      if (!exhibition) throw new Error("No active exhibition found.");

      const version = await tx.formVersion.findFirst({
        where: {
          organizationId: org.id,
          template: { archivedAt: null, status: "PUBLISHED" },
        },
        orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }],
        select: {
          id: true,
          versionNumber: true,
          template: { select: { id: true, name: true } },
        },
      });
      if (!version) throw new Error("No published form version found.");

      const vendorRole = await tx.role.findUnique({ where: { name: "VENDOR" } });
      if (!vendorRole) throw new Error("VENDOR role is missing.");

      const admin = await tx.user.findFirst({
        where: { organizationId: org.id, vendorId: null, status: "ACTIVE" },
        select: { id: true },
      });

      let vendor = await tx.vendor.findFirst({
        where: {
          organizationId: org.id,
          OR: [{ email: EMAIL }, { reference: REFERENCE }],
        },
      });

      if (vendor) {
        vendor = await tx.vendor.update({
          where: { id: vendor.id },
          data: {
            companyName: COMPANY,
            contactName: CONTACT,
            email: EMAIL,
            phone: PHONE,
            reference: REFERENCE,
            status: "ACTIVE",
            hidden: true,
            archivedAt: null,
            source: "MANUAL",
          },
        });
      } else {
        vendor = await tx.vendor.create({
          data: {
            organizationId: org.id,
            companyName: COMPANY,
            contactName: CONTACT,
            email: EMAIL,
            phone: PHONE,
            reference: REFERENCE,
            status: "ACTIVE",
            hidden: true,
            source: "MANUAL",
          },
        });
      }

      const stands = await replaceVendorStands(tx, org.id, vendor.id, STANDS);

      let user = await tx.user.findFirst({
        where: {
          organizationId: org.id,
          OR: [{ email: EMAIL }, { vendorId: vendor.id }],
        },
      });

      if (user) {
        user = await tx.user.update({
          where: { id: user.id },
          data: {
            email: EMAIL,
            name: CONTACT,
            vendorId: vendor.id,
            status: "ACTIVE",
            passwordHash,
            mustChangePassword: false,
          },
        });
      } else {
        user = await tx.user.create({
          data: {
            organizationId: org.id,
            email: EMAIL,
            name: CONTACT,
            vendorId: vendor.id,
            status: "ACTIVE",
            passwordHash,
            mustChangePassword: false,
          },
        });
      }

      await tx.userRole.upsert({
        where: { userId_roleId: { userId: user.id, roleId: vendorRole.id } },
        create: { userId: user.id, roleId: vendorRole.id },
        update: {},
      });

      await tx.vendorExhibition.upsert({
        where: { vendorId_exhibitionId: { vendorId: vendor.id, exhibitionId: exhibition.id } },
        create: { organizationId: org.id, vendorId: vendor.id, exhibitionId: exhibition.id },
        update: {},
      });

      const deadline = new Date();
      deadline.setDate(deadline.getDate() + 30);

      // Seed one assignment so syncStandAssignments can clone per stand.
      const existingOpen = await tx.formAssignment.findFirst({
        where: {
          organizationId: org.id,
          vendorId: vendor.id,
          exhibitionId: exhibition.id,
          formVersionId: version.id,
          status: { not: "REVOKED" },
        },
        select: { id: true },
      });

      if (!existingOpen) {
        await tx.formAssignment.create({
          data: {
            organizationId: org.id,
            vendorId: vendor.id,
            exhibitionId: exhibition.id,
            formVersionId: version.id,
            vendorStandId: stands[0]?.id ?? null,
            deadline,
            createdById: admin?.id ?? user.id,
            status: "INVITED",
          },
        });
      }

      await syncStandAssignments(tx, {
        organizationId: org.id,
        vendorId: vendor.id,
        createdById: admin?.id ?? user.id,
      });

      // Ensure every stand has its own INVITED/open assignment for this form.
      for (const stand of stands) {
        const linked = await tx.formAssignment.findFirst({
          where: {
            organizationId: org.id,
            vendorId: vendor.id,
            exhibitionId: exhibition.id,
            formVersionId: version.id,
            vendorStandId: stand.id,
            status: { not: "REVOKED" },
          },
          select: { id: true },
        });
        if (linked) continue;
        await tx.formAssignment.create({
          data: {
            organizationId: org.id,
            vendorId: vendor.id,
            exhibitionId: exhibition.id,
            formVersionId: version.id,
            vendorStandId: stand.id,
            deadline,
            createdById: admin?.id ?? user.id,
            status: "INVITED",
          },
        });
      }

      const assignments = await tx.formAssignment.findMany({
        where: { vendorId: vendor.id, status: { not: "REVOKED" } },
        select: {
          id: true,
          status: true,
          vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
        },
        orderBy: { createdAt: "asc" },
      });

      return {
        login: { email: EMAIL, password: PASSWORD },
        vendor: {
          id: vendor.id,
          companyName: vendor.companyName,
          hidden: true,
          reference: vendor.reference,
        },
        exhibition: { id: exhibition.id, name: exhibition.name, code: exhibition.code },
        form: {
          name: version.template.name,
          versionId: version.id,
          versionNumber: version.versionNumber,
        },
        stands: stands.map((row) => ({
          id: row.id,
          standNumber: row.standNumber,
          sponsor: row.sponsorCompanyName,
        })),
        assignments: assignments.map((row) => ({
          id: row.id,
          status: row.status,
          stand: row.vendorStand?.standNumber ?? null,
          sponsor: row.vendorStand?.sponsorCompanyName ?? null,
        })),
      };
    },
    { timeout: 60_000 },
  );

  console.log(JSON.stringify(result, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
