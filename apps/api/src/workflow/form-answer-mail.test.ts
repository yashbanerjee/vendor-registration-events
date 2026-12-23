import assert from "node:assert/strict";
import test from "node:test";
import { formAnswerUpdateMail, isRemovableTextField, textAnswerForMail } from "./form-answer-mail";

test("stand and sponsor stay locked when the stand already has those details", () => {
  const stand = { standNumber: "H3-P04", sponsorCompanyName: "IBM" };
  assert.equal(isRemovableTextField({ type: "text", key: "national_address" }, stand), true);
  assert.equal(isRemovableTextField({ type: "text", key: "sponsor_exhibitor_company_name" }, stand), false);
  assert.equal(isRemovableTextField({ type: "text", key: "stand_number" }, stand), false);
  assert.equal(isRemovableTextField({ type: "file", key: "vat_certificate" }, stand), false);
});

test("removed text-field mail includes the previous answer", () => {
  const mail = formAnswerUpdateMail({
    companyName: "IBM",
    formName: "Stand form",
    exhibitionName: "IKTVA 2027",
    standLabel: "stand H3-P04 (IBM)",
    standNumber: "H3-P04",
    removedFiles: [],
    uploadedFiles: [],
    removedAnswers: [{ label: "National Address", text: "الرياض - حي صحافة" }],
  });
  assert.match(mail.vendorBodyText, /National Address/);
  assert.match(mail.vendorBodyText, /Removed text: الرياض - حي صحافة/);
  assert.match(mail.vendorBodyText, /fill any missing answers/);
  assert.match(mail.bodyText, /Removed text: الرياض - حي صحافة/);
  assert.equal(textAnswerForMail({ type: "select", options: [{ value: "yes", label: "Yes" }] }, "yes"), "Yes");
});
