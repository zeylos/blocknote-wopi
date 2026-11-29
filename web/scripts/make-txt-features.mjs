import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const out = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "tests", "corpus", "txt-features");
mkdirSync(out, { recursive: true });

const BOM = "﻿";
const files = {
  "01-bom-lf": `${BOM}first\nsecond\n`,
  "02-lf": "one\ntwo\nthree\n",
  "03-crlf": "one\r\ntwo\r\nthree\r\n",
  "04-cr": "one\rtwo\rthree\r",
  "05-mixed-lf-crlf": "one\ntwo\r\nthree\nfour\r\nfive\n",
  "06-mixed-lf-cr": "one\ntwo\rthree\nfour\rfive\n",
  "07-mixed-crlf-cr": "one\r\ntwo\rthree\r\nfour\rfive\r\n",
  "08-mixed-all": "a\nb\r\nc\rd\ne\r\nf\rg\n",
  "09-no-final-newline": "one\ntwo\nthree",
  "10-no-final-newline-crlf": "one\r\ntwo\r\nthree",
  "11-several-final-newlines": "one\n\n\n\n",
  "12-only-line-ends": "\n\n\n",
  "13-only-crlf": "\r\n\r\n",
  "14-zero-bytes": "",
  "15-one-byte": "a",
  "16-one-line-end": "\n",
  "17-tabs": "\tindent\n\t\tdeeper\ncol1\tcol2\tcol3\n",
  "18-outer-spaces": "  leading\ntrailing  \n  both  \n",
  "19-space-only-lines": "a\n   \n\t\nb\n",
  "20-unicode-spaces": "no break\nem space\nthin space\nideographic　space\nzero​width\n",
  "21-emoji-astral": "emoji \u{1F600} \u{1F468}‍\u{1F469}‍\u{1F467}\nmath \u{1D54F}\nhan \u{20000}\n",
  "22-combining": "é ä ç\nनि\n",
  "23-rtl": "שלום עולם\nمرحبا بالعالم\nmixed abc אבג 123\n",
  "24-long-line": `${"abcdefghij".repeat(10_000)}\n`,
  "25-many-lines": Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n") + "\n",
  "26-nul": "a\u0000b\n",
  "27-c0-soh": "a\u0001b\n",
  "28-c0-backspace": "a\u0008b\n",
  "29-vertical-tab": "a\u000Bb\n",
  "30-form-feed": "a\u000Cb\n",
  "31-escape": "a\u001Bb\n",
  "32-delete": "a\u007Fb\n",
  "33-lone-cr-in-lf": "a\rb\nc\nd\n",
  "34-line-separator": "a b\n",
  "35-paragraph-separator": "a b\n",
  "36-next-line": "a\u0085b\n",
  "37-inner-bom": "a﻿b\n",
  "38-double-bom": `${BOM}${BOM}a\n`,
  "39-bom-only": BOM,
  "40-markdown-looking": "# x\n- x\n* y\n1. z\n> quote\n**b** _i_ `c`\n[a](b)\n![i](u)\n<div>x</div>\n---\n| a | b |\n",
  "41-urls": "see http://example.com and www.example.org or mail@example.com\n",
  "42-trailing-hard-spaces": "a  \nb\\\nc\n",
  "43-crlf-one-lf": "one\r\ntwo\r\nthree\nfour\r\nfive\r\n",
  "44-lf-final-crlf": "one\ntwo\nthree\nfour\r\n",
  "45-cr-one-crlf": "one\rtwo\rthree\r\nfour\rfive\r",
};

for (const [name, text] of Object.entries(files)) writeFileSync(join(out, `${name}.txt`), text, "utf8");
console.log(`Wrote ${Object.keys(files).length} files to ${out}`);
