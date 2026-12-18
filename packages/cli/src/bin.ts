#!/usr/bin/env node
import { runFoundryCli } from "./cli-runner.js";

void runFoundryCli(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
