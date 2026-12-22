import { readFileSync, writeFileSync } from "node:fs";

const lines = readFileSync("storage/material-spec-exports/sheet-paste.tsv", "utf8")
  .replace(/\r/g, "")
  .trimEnd()
  .split("\n");

const fg = lines
  .slice(1)
  .map((line) => {
    const cols = line.split("\t");
    const date = cols[5] || "";
    const link = cols[6] || "";
    return `${date ? `'${date}` : ""}\t${link}`;
  })
  .join("\n");

writeFileSync("storage/material-spec-exports/sheet-fg.tsv", fg);
writeFileSync("storage/material-spec-exports/sheet-extra.tsv", lines.slice(45).join("\n"));
console.log(JSON.stringify({ fgRows: fg.split("\n").length, fgChars: fg.length }));
