import assert from "node:assert/strict";
import test from "node:test";
import { isOffice365Host, normalizeSmtpEndpoint, smtpSettingsProblem, smtpTransportOptions } from "./smtp-options";

test("Office 365 always uses STARTTLS on 587, never port 465", () => {
  assert.equal(isOffice365Host("SMTP.Office365.com "), true);
  assert.deepEqual(normalizeSmtpEndpoint({ host: "smtp.office365.com", port: 465, secure: true }), { port: 587, secure: false });
  assert.deepEqual(normalizeSmtpEndpoint({ host: "smtp.office365.com", port: 25, secure: true }), { port: 25, secure: false });
  assert.match(smtpSettingsProblem({ host: "smtp.office365.com", port: 465 }) ?? "", /587/);
  assert.equal(smtpSettingsProblem({ host: "smtp.office365.com", port: 587 }), null);
});

test("Office 365 requires TLS 1.2+ and STARTTLS on any port, with auth", () => {
  for (const port of [587, 25]) {
    const options = smtpTransportOptions({ host: "smtp.office365.com", port, secure: false, user: "info@example.com", password: "x" });
    assert.equal(options.secure, false);
    assert.equal(options.requireTLS, true);
    assert.equal(options.tls?.minVersion, "TLSv1.2");
    assert.equal(options.tls?.servername, "smtp.office365.com");
    assert.deepEqual(options.auth, { user: "info@example.com", pass: "x" });
  }
});

test("local dev mail catchers do not force TLS", () => {
  const options = smtpTransportOptions({ host: "localhost", port: 1025, secure: false, user: "", password: "" });
  assert.equal(options.requireTLS, false);
  assert.equal(options.tls, undefined);
  assert.equal(options.auth, undefined);
});

test("other remote hosts with a login never send it in plain text", () => {
  const options = smtpTransportOptions({ host: "mail.example.com", port: 2525, secure: false, user: "u", password: "p" });
  assert.equal(options.requireTLS, true);
});
