import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cliDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcPath = resolve(cliDir, "../../README.md");
const dstPath = join(cliDir, "README.md");

const replacements = [
  [
    'src="docs/loredesk-icon-animated.svg"',
    'src="https://raw.githubusercontent.com/loredesk/loredesk/main/docs/loredesk-icon-animated.svg"',
  ],
  [
    'srcset="docs/loredesk-icon-indigo.svg"',
    'srcset="https://raw.githubusercontent.com/loredesk/loredesk/main/docs/loredesk-icon-indigo.svg"',
  ],
  ["](docs/demo.gif)", "](https://raw.githubusercontent.com/loredesk/loredesk/main/docs/demo.gif)"],
  [
    "](docs/ui-my-tasks.png)",
    "](https://raw.githubusercontent.com/loredesk/loredesk/main/docs/ui-my-tasks.png)",
  ],
  [
    "](docs/ui-graph.png)",
    "](https://raw.githubusercontent.com/loredesk/loredesk/main/docs/ui-graph.png)",
  ],
  ["](docs/spec.md)", "](https://github.com/loredesk/loredesk/blob/main/docs/spec.md)"],
  ["](docs/templates.md)", "](https://github.com/loredesk/loredesk/blob/main/docs/templates.md)"],
  ["](CHANGELOG.md)", "](https://github.com/loredesk/loredesk/blob/main/CHANGELOG.md)"],
  ["](ROADMAP.md)", "](https://github.com/loredesk/loredesk/blob/main/ROADMAP.md)"],
  ["](SECURITY.md)", "](https://github.com/loredesk/loredesk/blob/main/SECURITY.md)"],
  ["](TEAM.md)", "](https://github.com/loredesk/loredesk/blob/main/TEAM.md)"],
  ["](LICENSE)", "](https://github.com/loredesk/loredesk/blob/main/LICENSE)"],
];

let content = await readFile(srcPath, "utf8");

for (const [from, to] of replacements) {
  if (!content.includes(from)) {
    console.warn(`Warning: expected pattern not found in ${srcPath}: ${from}`);
    continue;
  }
  content = content.replaceAll(from, to);
}

await writeFile(dstPath, content, "utf8");
