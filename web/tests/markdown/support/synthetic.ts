// Five synthetic files of normal content, 235 KiB each. They have the shape of a changelog, an API reference, an article, a link list, and a code sample.
const TARGET = 235 * 1024;
const build = (unit: (i: number) => string): string => {
  let text = "";
  for (let i = 0; text.length < TARGET; i++) text += unit(i);
  return text;
};

const words = "the server keeps one room for each file and the seeder parses the bytes into blocks while other users wait".split(" ");
const sentence = (i: number, n = 14) => Array.from({ length: n }, (_, k) => words[(i * 7 + k * 3) % words.length]).join(" ");
const changelog = (): string => build((i: number) => `## [${Math.floor(i / 10)}.${i % 10}.0] - 2026-0${1 + (i % 9)}-1${i % 10}\n\n### Added\n\n- Add the option \`--flag-${i}\` to ${sentence(i, 8)} ([#${1000 + i}](https://example.org/pr/${1000 + i}))\n- ${sentence(i + 1, 10)}.\n\n### Fixed\n\n- Fix **${sentence(i + 2, 3)}** in \`module_${i}.go\`.\n  - Nested note: ${sentence(i + 3, 6)}.\n\n`);
const api_reference = (): string => build((i: number) => `### \`GET /api/v1/resource${i}/{id}\`\n\n${sentence(i, 20)}.\n\n| Parameter | Type | Required | Description |\n|---|---|:---:|---|\n` + Array.from({ length: 6 }, (_, k) => `| \`param${k}\` | \`string\` | ${k % 2 ? "yes" : "no"} | ${sentence(i + k, 6)} |\n`).join("") + `\n\`\`\`json\n{ "id": ${i}, "name": "item-${i}", "tags": ["a", "b"] }\n\`\`\`\n\n`);
const article = (): string => build((i: number) => (i % 8 === 0 ? `## Section ${i / 8}\n\n` : "") + `${sentence(i, 25)} *${sentence(i + 1, 3)}* and a [reference](https://example.org/ref/${i}) with \`inline code\`. ${sentence(i + 2, 20)}.\n\n` + (i % 5 === 0 ? `> ${sentence(i + 3, 15)}\n>\n> - quoted item\n\n` : "") + (i % 6 === 0 ? `1. First ${sentence(i, 5)}\n   - sub item ${sentence(i + 1, 4)}\n     - deeper ${sentence(i + 2, 3)}\n2. Second\n\n` : ""));
const links = (): string => build((i: number) => (i % 25 === 0 ? `\n## Category ${i / 25}\n\n` : "") + `- [Project ${i}](https://example.org/project/${i}) - ${sentence(i, 9)}\n` + (i % 4 === 0 ? `  - [Mirror](https://mirror.example.org/${i}) <https://example.org/auto/${i}>\n` : ""));
const code_fences = (): string => build((i: number) => `#### Example ${i}\n\n\`\`\`${["js", "go", "python", "bash"][i % 4]}\nfunction example${i}(a, b) {\n  // ${sentence(i, 6)}\n  const x = a * ${i} + b;\n  if (x > 10) { return [x, "${sentence(i + 1, 3)}"]; }\n  for (let k = 0; k < x; k++) console.log(k);\n  return null;\n}\n\`\`\`\n\n`);

export const syntheticFiles: Record<string, () => string> = { changelog, "api-reference": api_reference, article, links, "code-fences": code_fences };
