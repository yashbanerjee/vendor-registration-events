import assert from "node:assert/strict";
import test from "node:test";
import { composeEmailTemplate } from "./email-catalog";
import { absoluteUrl, publicActionUrl, renderEmail } from "./email-templates";

test("submission received mail to a contractor carries the WhatsApp support number", () => {
  const rendered = renderEmail({
    template: "submission-ack",
    audience: "vendor",
    organizationName: "iktva",
    title: "We received your submission",
    body: "Thank you.",
  });
  assert.match(rendered.html, /\+966 56 514 2018/);
  assert.match(rendered.html, /https:\/\/wa\.me\/966565142018/);
  assert.match(rendered.text, /For further enquiries, please contact us via WhatsApp at \+966 56 514 2018/);
  const admin = renderEmail({ template: "submission-ack", audience: "admin", organizationName: "iktva", title: "Submission", body: "New." });
  assert.doesNotMatch(admin.html, /514 2018/);
});

test("email templates escape content and keep the action link", () => {
  const logoUrl = "https://example.com/logo-iktva-forum.png";
  const rendered = renderEmail({
    template: "approved",
    audience: "vendor",
    organizationName: "Vedha <script>",
    title: "Approved",
    body: "Line one.\n\n<script>alert(1)</script>",
    actionUrl: absoluteUrl("/vendor/assignments/1", "http://localhost:3000"),
    logoUrl,
  });
  assert.match(rendered.html, /iktva 2027/);
  assert.match(rendered.html, new RegExp(`src="${logoUrl.replace(/\./g, "\\.")}"`));
  assert.doesNotMatch(rendered.html, /margin:0 0 8px;color:#d1a06e/);
  assert.doesNotMatch(rendered.html, /Vedha/);
  assert.match(rendered.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(rendered.html, /href="http:\/\/localhost:3000\/vendor\/assignments\/1"/);
  assert.match(rendered.html, /charset="utf-8"/);
  assert.match(rendered.html, /background:#07090b/);
  assert.match(rendered.html, /View the approved form/);
  assert.match(rendered.html, /If the button does not work/);
  assert.doesNotMatch(rendered.html, /cid:s7-logo/);
  assert.doesNotMatch(rendered.html, /<script>/);
});

test("invitation button keeps the public link when the sender origin is local", () => {
  const tokenPath = "/invite/public-token";
  const publicLink = `https://vendor-registration-events-production.up.railway.app${tokenPath}`;
  const resolved = publicActionUrl({
    link: tokenPath,
    text: `Open this secure link: ${publicLink}\nThe link expires in 72 hours.`,
    origin: "http://localhost:3002",
  });
  assert.equal(resolved, publicLink);
  const rendered = renderEmail({
    template: "invitation",
    audience: "vendor",
    organizationName: "Vedha",
    title: "Complete New Form",
    body: `Open this secure link: ${publicLink}`,
    actionUrl: resolved,
  });
  assert.match(rendered.html, new RegExp(`href="${publicLink}"`));
  assert.doesNotMatch(rendered.html, /localhost/);
});

test("national address PDF receipt mail names the contractor and stand", () => {
  const copy = composeEmailTemplate("national-address-pdf-received-admin", {
    companyName: "Flash Diamond Trading Company",
    contactName: "Masood Thondi Poyil",
    email: "masood.tp@flashd-sa.com",
    phone: "00966501848973",
    standNumber: "H1-G02",
    sponsorCompanyName: "Honeywell Technologies",
    filename: "National Address.pdf",
    exhibitionName: "iktva 2027",
    link: "https://iktva.raa-controldeck.com/admin/national-address-pdf",
  });
  assert.equal(copy.audience, "admin");
  assert.match(copy.subject, /Flash Diamond Trading Company/);
  assert.match(copy.subject, /H1-G02/);
  assert.match(copy.body, /Masood Thondi Poyil/);
  assert.match(copy.body, /Stand: H1-G02/);
  assert.match(copy.body, /National Address\.pdf/);
});
