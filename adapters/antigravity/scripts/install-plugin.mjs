#!/usr/bin/env node
import { installAntigravityPlugin } from "../dist/install-plugin.js";

const targetArgIdx = process.argv.indexOf("--target");
const targetDir = targetArgIdx !== -1 ? process.argv[targetArgIdx + 1] : undefined;
const result = installAntigravityPlugin({ targetDir });
console.log(JSON.stringify({ ok: true, ...result }, null, 2));
