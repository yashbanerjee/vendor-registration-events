import { describe, expect, it } from "vitest";
import { collapseDuplicateStandSponsor, groupStandFileRows } from "./stands";

describe("stand list rows", () => {
  it("keeps one row when a stand has several design files", () => {
    const rows = groupStandFileRows([
      { id: "a", rowKey: "a", standNumber: "TE-G01", sponsorCompanyName: "Sinsina holding", filename: "booth-a.pdf", unread: true },
      { id: "b", rowKey: "b", standNumber: "TE G01", sponsorCompanyName: "Sinsina holding", filename: "booth-b.pdf" },
      { id: "c", rowKey: "c", standNumber: "H5-D03", sponsorCompanyName: "solutions by stc", filename: "one.pdf" },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.files).toHaveLength(2);
    expect(rows[0]?.filename).toBe("booth-a.pdf; booth-b.pdf");
    expect(rows[0]?.unread).toBe(true);
    expect(rows[1]?.standNumber).toBe("H5-D03");
  });

  it("keeps the same stand when the sponsor is different", () => {
    const rows = collapseDuplicateStandSponsor([
      { standNumber: "H1-G02", sponsorCompanyName: "Sponsor A" },
      { standNumber: "H1-G02", sponsorCompanyName: "Sponsor B" },
      { standNumber: "H1-G02", sponsorCompanyName: "Sponsor A" },
    ]);
    expect(rows).toHaveLength(2);
  });
});
