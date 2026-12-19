/**
 * Move stand TE-P04 only onto a contractor account for rhey@habiarabia.com.
 * Paulo's other stands keep paulo@habiarabia.com.
 *
 *   npx tsx --env-file=.env scripts/move-tep04-to-rhey.ts --apply
 */
import { randomInt } from "node:crypto";
import { Algorithm, hash as argonHash } from "@node-rs/argon2";
import { PrismaClient } from "@prisma/client";
import { flattenedDetails } from "../src/common/vendor-details";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const APPLY = process.argv.includes("--apply");

const PAULO_EMAIL = "paulo@habiarabia.com";
const RHEY_EMAIL = "rhey@habiarabia.com";
const STAND = "TE-P04";
const argonOptions = { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 };

function temporaryPassword() {
  const alphabet = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  while (out.length < 16) out += alphabet[randomInt(alphabet.length)];
  return out;
}

function randomReference() {
  return `VND-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
}

async function main() {
  const password = temporaryPassword();
  const passwordHash = await argonHash(password, argonOptions);

  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

    const paulo = await tx.vendor.findFirst({
      where: { email: PAULO_EMAIL, archivedAt: null },
      include: {
        stands: { orderBy: { sortOrder: "asc" } },
        exhibitions: true,
      },
    });
    if (!paulo) throw new Error("Paulo contractor not found.");

    const stand = paulo.stands.find((row) => row.standNumber.replace(/\s+/g, "").toUpperCase() === STAND);
    if (!stand) throw new Error("TE-P04 is not on Paulo's contractor.");

    const existingRheyVendor = await tx.vendor.findFirst({
      where: { organizationId: paulo.organizationId, email: RHEY_EMAIL },
    });
    const existingRheyUser = await tx.user.findUnique({ where: { email: RHEY_EMAIL } });
    if (existingRheyVendor || existingRheyUser) {
      throw new Error("rhey@habiarabia.com already has a live account.");
    }

    const assignments = await tx.formAssignment.findMany({
      where: { vendorId: paulo.id, vendorStandId: stand.id },
      select: { id: true, status: true },
    });

    const remaining = paulo.stands
      .filter((row) => row.id !== stand.id)
      .map((row) => ({ standNumber: row.standNumber, sponsorCompanyName: row.sponsorCompanyName }));
    const pauloFlat = flattenedDetails({ stands: remaining });
    const rheyFlat = flattenedDetails({
      stands: [{ standNumber: stand.standNumber, sponsorCompanyName: stand.sponsorCompanyName }],
    });

    if (!APPLY) {
      return {
        apply: false,
        stand: { id: stand.id, standNumber: stand.standNumber, sponsor: stand.sponsorCompanyName },
        assignments,
        pauloKeeps: remaining,
        newEmail: RHEY_EMAIL,
      };
    }

    const admin = await tx.user.findFirst({
      where: { organizationId: paulo.organizationId, vendorId: null, status: "ACTIVE" },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    const vendorRole = await tx.role.findUnique({ where: { name: "VENDOR" } });
    if (!vendorRole) throw new Error("VENDOR role missing.");

    const rhey = await tx.vendor.create({
      data: {
        organizationId: paulo.organizationId,
        reference: randomReference(),
        companyName: paulo.companyName,
        contactName: "Rhey Recto",
        email: RHEY_EMAIL,
        phone: "+966541731310",
        status: "ACTIVE",
        source: "MANUAL",
        standNumber: rheyFlat.standNumber,
        sponsorCompanyName: rheyFlat.sponsorCompanyName,
      },
    });

    await tx.user.create({
      data: {
        organizationId: paulo.organizationId,
        email: RHEY_EMAIL,
        name: "Rhey Recto",
        passwordHash,
        status: "ACTIVE",
        mustChangePassword: true,
        vendorId: rhey.id,
        roles: { create: { roleId: vendorRole.id } },
      },
    });

    for (const link of paulo.exhibitions) {
      await tx.vendorExhibition.create({
        data: {
          organizationId: paulo.organizationId,
          vendorId: rhey.id,
          exhibitionId: link.exhibitionId,
        },
      });
    }

    await tx.vendorStand.update({
      where: { id: stand.id },
      data: { vendorId: rhey.id, sortOrder: 0 },
    });

    await tx.formAssignment.updateMany({
      where: { id: { in: assignments.map((row) => row.id) } },
      data: { vendorId: rhey.id },
    });

    await tx.document.updateMany({
      where: { assignmentId: { in: assignments.map((row) => row.id) } },
      data: { vendorId: rhey.id },
    });

    await tx.vendor.update({
      where: { id: paulo.id },
      data: {
        standNumber: pauloFlat.standNumber,
        sponsorCompanyName: pauloFlat.sponsorCompanyName,
      },
    });

    await tx.auditLog.create({
      data: {
        organizationId: paulo.organizationId,
        actorId: admin?.id ?? null,
        actorRole: "admin",
        action: "vendor.stand_email_split",
        resourceType: "vendor",
        resourceId: rhey.id,
        vendorId: rhey.id,
        previousValue: { stand: STAND, email: PAULO_EMAIL, vendorId: paulo.id },
        newValue: { stand: STAND, email: RHEY_EMAIL, vendorId: rhey.id },
      },
    });

    const verifyPaulo = await tx.vendor.findUniqueOrThrow({
      where: { id: paulo.id },
      select: {
        email: true,
        standNumber: true,
        stands: { select: { standNumber: true, sponsorCompanyName: true } },
      },
    });
    const verifyRhey = await tx.vendor.findUniqueOrThrow({
      where: { id: rhey.id },
      select: {
        email: true,
        contactName: true,
        standNumber: true,
        stands: { select: { standNumber: true, sponsorCompanyName: true } },
      },
    });

    return { apply: true, paulo: verifyPaulo, rhey: verifyRhey, movedAssignments: assignments.length };
  });

  console.log(JSON.stringify(result, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
