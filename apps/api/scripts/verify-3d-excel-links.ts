import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";

async function main() {
  const file = path.join(os.homedir(), "Downloads", "IKTVA27-3D-Render-Report-with-links.xlsx");
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const sheet = wb.getWorksheet("Submitted 3D render");
  if (!sheet) throw new Error("sheet missing");
  const headers = sheet.getRow(4).values;
  const row = sheet.getRow(5);
  let linked = 0;
  sheet.eachRow((r, n) => {
    if (n < 5) return;
    const value = r.getCell(8).value;
    if (value && typeof value === "object" && ("hyperlink" in value || "formula" in value)) linked += 1;
  });
  console.log(
    JSON.stringify(
      {
        headers,
        file: row.getCell(7).value,
        drawingLink: row.getCell(8).value,
        download: row.getCell(9).value,
        linkedRows: linked,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
