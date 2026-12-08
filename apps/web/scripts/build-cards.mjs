import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const __dirname = dirname(fileURLToPath(import.meta.url));
const cardsRoot = resolve(__dirname, "../src/cards");
const outDir = resolve(__dirname, "../dist-cards");

const cardNames = ["workflow-card", "kanban-card", "team-card"];

for (let i = 0; i < cardNames.length; i += 1) {
  const name = cardNames[i];
  await build({
    root: cardsRoot,
    plugins: [react(), viteSingleFile()],
    logLevel: "warn",
    build: {
      outDir,
      emptyOutDir: i === 0,
      rollupOptions: {
        input: resolve(cardsRoot, `${name}.html`),
      },
    },
  });
}
