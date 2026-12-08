import { PrismaClient } from "@prisma/client";
import { encryptString } from "../src/common/crypto";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";
import { graphMailFromSettings } from "../src/jobs/graph-mail";

const prisma = new PrismaClient();

/**
 * Saves Microsoft Graph mail settings into organization.settings (DB only).
 * Pass values via env for this one-shot run so they are not stored in the script file.
 */
async function main() {
  const tenantId = process.env.PATCH_GRAPH_TENANT_ID?.trim() || "";
  const clientId = process.env.PATCH_GRAPH_CLIENT_ID?.trim() || "";
  const clientSecret = process.env.PATCH_GRAPH_CLIENT_SECRET?.trim() || "";
  const sender = process.env.PATCH_GRAPH_SENDER?.trim() || "order@iktva.sa";
  if (!tenantId || !clientId || !clientSecret) {
    throw new Error("PATCH_GRAPH_TENANT_ID, PATCH_GRAPH_CLIENT_ID, and PATCH_GRAPH_CLIENT_SECRET are required.");
  }

  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const org = await tx.organization.findFirst({
      select: { id: true, name: true, settings: true },
      orderBy: { createdAt: "asc" },
    });
    if (!org) throw new Error("No organization found.");
    const settings = {
      ...parseStored(org.settings),
      mailMethod: "microsoft_graph" as const,
      graphTenantId: tenantId,
      graphClientId: clientId,
      graphClientSecretEnc: encryptString(clientSecret),
      graphSender: sender,
      emailFromAddress: sender,
    };
    await tx.organization.update({ where: { id: org.id }, data: { settings: settings as object } });
    return { id: org.id, name: org.name, settings };
  });

  const mail = effectiveSettings(result.settings);
  const graph = graphMailFromSettings(mail);
  console.log(JSON.stringify({
    org: result.name,
    mailMethod: mail.mailMethod,
    graphReady: Boolean(graph),
    tenantId: mail.graphTenantId,
    clientId: mail.graphClientId,
    sender: mail.graphSender,
    secretSet: mail.graphClientSecretSet,
  }, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
