#!/usr/bin/env node
// Thin wrapper so the CLI can be run from scripts/ without installing the package.
// Run "npm run build" first.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const res = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(res.status ?? 1);
