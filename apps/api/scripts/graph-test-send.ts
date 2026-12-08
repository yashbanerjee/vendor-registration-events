import { PrismaClient } from "@prisma/client";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";

const prisma = new PrismaClient();
const to = process.argv[2] || "saadbhati1002@gmail.com";

/**
 * Sends a test message via Microsoft Graph using credentials saved in organization settings (DB).
 * Usage: npx tsx --env-file=.env scripts/graph-test-send.ts [to]
 */
async function main() {
  const org = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    return tx.organization.findFirst({ select: { id: true, name: true, settings: true }, orderBy: { createdAt: "asc" } });
  });
  if (!org) throw new Error("No organization found.");
  const mail = effectiveSettings(parseStored(org.settings));
  const graph = graphMailFromSettings(mail);
  if (!graph) {
    throw new Error("Microsoft Graph is not configured. Save tenant ID, client ID, client secret (and sender) in Admin → Settings.");
  }
  console.log(JSON.stringify({
    org: org.name,
    tenantId: graph.tenantId,
    clientId: graph.clientId,
    sender: graph.sender,
    secretLength: graph.clientSecret.length,
    to,
  }, null, 2));
  const info = await sendGraphMail(graph, {
    to,
    subject: "iktva 2027 Graph mail test",
    text: "This is a Microsoft Graph test email from the iktva 2027 vendor portal.",
    html: "<p>This is a Microsoft Graph test email from the <strong>iktva 2027</strong> vendor portal.</p>",
    fromName: mail.emailFromName || "iktva 2027",
    replyTo: mail.emailFromAddress || graph.sender,
  });
  console.log(JSON.stringify(info, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
