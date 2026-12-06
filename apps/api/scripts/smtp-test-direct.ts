import nodemailer from "nodemailer";

/** Tests SMTP credentials from env (SMTP_TEST_*) without touching the database. */
async function main() {
  const host = process.env.SMTP_TEST_HOST || "smtp.office365.com";
  const port = Number(process.env.SMTP_TEST_PORT || 587);
  const user = process.env.SMTP_TEST_USER || "";
  const pass = process.env.SMTP_TEST_PASS || "";
  const to = process.env.SMTP_TEST_TO || "saadbhati1002@gmail.com";
  const secure = port === 465;
  const transport = nodemailer.createTransport({ host, port, secure, requireTLS: !secure, auth: { user, pass } });
  await transport.verify();
  console.log("SMTP login OK");
  const info = await transport.sendMail({
    from: `iktva 2027 <${user}>`,
    to,
    subject: "iktva 2027 SMTP test",
    text: "This is a test email from the iktva 2027 vendor portal.",
  });
  console.log(JSON.stringify({ accepted: info.accepted, rejected: info.rejected, response: info.response }, null, 2));
}

main().catch((error: unknown) => {
  const e = error as { message?: string; code?: string; responseCode?: number; command?: string };
  console.error(JSON.stringify({ message: e.message, code: e.code, responseCode: e.responseCode, command: e.command }, null, 2));
  process.exit(1);
});
