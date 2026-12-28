import { describe, expect, it } from "vitest";
import { sheetCellText } from "./sheet-text";

describe("sheetCellText", () => {
  it("reads a rich-text hyperlink cell as plain text", () => {
    expect(sheetCellText({
      richText: [{ font: { size: 12, name: "Times New Roman" }, text: "cp@nextandbuild.com" }],
    })).toBe("cp@nextandbuild.com");
  });

  it("reads a hyperlink value that stores rich text", () => {
    expect(sheetCellText({
      text: { richText: [{ text: "cp@nextandbuild.com" }] },
      hyperlink: "mailto:cp@nextandbuild.com",
    })).toBe("cp@nextandbuild.com");
  });

  it("keeps ordinary strings and formula results", () => {
    expect(sheetCellText("Stand H5-S05")).toBe("Stand H5-S05");
    expect(sheetCellText({ formula: "A1", result: 12 })).toBe("12");
  });
});
