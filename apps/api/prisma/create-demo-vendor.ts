/**
 * Creates (or refreshes) a hidden demo contractor that is assigned to the live form(s).
 *
 * The demo contractor can log in to the contractor portal and fill / submit the form, but it never
 * appears in admin lists, counts, exports or emails (vendors.hidden = true).
 *
 *   npm run demo:vendor
 *   DEMO_VENDOR_EMAIL=demo@example.com DEMO_VENDOR_PASSWORD='Str0ng!Pass' npm run demo:vendor
 */
import { randomBytes } from "node:crypto";
import { Algorithm, hash } from "@node-rs/argon2";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const argon = { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 };

const email = (process.env.DEMO_VENDOR_EMAIL ?? "demo.contractor@iktva-demo.com").trim().toLowerCase();
const password = process.env.DEMO_VENDOR_PASSWORD ?? "Demo#Contractor2027";
const companyName = process.env.DEMO_VENDOR_COMPANY ?? "Demo Contractor Co.";
const deadline = new Date(process.env.DEFAULT_FORM_DEADLINE ?? "2026-12-15T23:59:59+05:30");

async function main() {
  const passwordHash = await hash(password, argon);
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

    const admin = await tx.user.findFirst({ where: { vendorId: null, roles: { some: { role: { name: "ORG_ADMIN" } } } }, orderBy: { createdAt: "asc" } });
    if (!admin) throw new Error("No admin user found.");
    const organizationId = admin.organizationId;
    const vendorRole = await tx.role.findUniqueOrThrow({ where: { name: "VENDOR" } });

    // Prefer the forms behind the registration links, otherwise every published form.
    const links = await tx.registrationLink.findMany({ where: { organizationId, active: true }, select: { exhibitionId: true, formVersionId: true } });
    let targets = links.map((link) => ({ exhibitionId: link.exhibitionId, formVersionId: link.formVersionId }));
    if (!targets.length) {
      const exhibition = await tx.exhibition.findFirst({ where: { organizationId, status: "PUBLISHED" }, orderBy: { startsAt: "desc" } });
      if (!exhibition) throw new Error("No published event found.");
      const templates = await tx.formTemplate.findMany({
        where: { organizationId, archivedAt: null, OR: [{ scope: "GLOBAL" }, { exhibitionId: exhibition.id }] },
        include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
      });
      targets = templates.flatMap((template) => (template.versions[0] ? [{ exhibitionId: exhibition.id, formVersionId: template.versions[0].id }] : []));
    }
    if (!targets.length) throw new Error("No published form found to assign.");

    const existing = await tx.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } } });
    if (existing && !existing.vendorId) throw new Error(`${email} belongs to an admin account. Choose another DEMO_VENDOR_EMAIL.`);

    const vendor = existing?.vendorId
      ? await tx.vendor.update({
          where: { id: existing.vendorId },
          data: { hidden: true, status: "ACTIVE", archivedAt: null, companyName },
        })
      : await tx.vendor.create({
          data: {
            organizationId,
            reference: `DEMO-${randomBytes(3).toString("hex").toUpperCase()}`,
            companyName,
            contactName: "Demo Contractor",
            email,
            phone: "0500000000",
            status: "ACTIVE",
            source: "MANUAL",
            hidden: true,
          },
        });

    if (existing) {
      await tx.user.update({ where: { id: existing.id }, data: { passwordHash, status: "ACTIVE", mustChangePassword: false } });
    } else {
      await tx.user.create({
        data: {
          organizationId,
          email,
          name: "Demo Contractor",
          passwordHash,
          status: "ACTIVE",
          mustChangePassword: false,
          vendorId: vendor.id,
          roles: { create: { roleId: vendorRole.id } },
        },
      });
    }

    for (const target of targets) {
      await tx.vendorExhibition.upsert({
        where: { vendorId_exhibitionId: { vendorId: vendor.id, exhibitionId: target.exhibitionId } },
        update: {},
        create: { organizationId, vendorId: vendor.id, exhibitionId: target.exhibitionId },
      });
      const assignment = await tx.formAssignment.findFirst({
        where: { vendorId: vendor.id, exhibitionId: target.exhibitionId, formVersionId: target.formVersionId },
      });
      if (assignment) {
        if (assignment.status === "REVOKED") {
          await tx.formAssignment.update({ where: { id: assignment.id }, data: { status: "INVITED", deadline, lockVersion: { increment: 1 } } });
        }
      } else {
        await tx.formAssignment.create({
          data: {
            organizationId,
            vendorId: vendor.id,
            exhibitionId: target.exhibitionId,
            formVersionId: target.formVersionId,
            createdById: admin.id,
            status: "INVITED",
            deadline,
            invitationSentAt: new Date(),
          },
        });
      }
    }
    console.log(`Demo contractor ready (${targets.length} form${targets.length === 1 ? "" : "s"} assigned).`);
  });
  console.log(`Email:    ${email}`);
  console.log(`Password: ${password}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
