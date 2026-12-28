#!/usr/bin/env node
import { createCli } from "./cli-core.js";
import { fileURLToPath } from "node:url";
import { EXIT } from "./exit-codes.js";
import { quietPipes } from "./ouro-ax/cli.ts";
import { behindLine } from "./update.js";

quietPipes(process);

const cli = createCli({
  stdout: (chunk) => process.stdout.write(chunk),
  stderr: (chunk) => process.stderr.write(chunk)
});

const argv = process.argv.slice(2);
const exitCode = await cli(argv);
process.exitCode = exitCode;

if (!argv.includes("update")) {
  const refused = exitCode === EXIT.usage || exitCode === EXIT.invalid;
  const line = behindLine(fileURLToPath(new URL("..", import.meta.url)), refused);
  if (line) process.stderr.write(`${line}\n`);
}
