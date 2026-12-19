#!/usr/bin/env node
import { runAction } from "./index.js";
try {
    const result = await runAction(process.env);
    if (result.failed) {
        process.stderr.write(`code-inventory-action: ${result.failureMessage ?? 'fail-on gate triggered.'}\n`);
        process.exitCode = 1;
    }
}
catch (error) {
    process.stderr.write(`code-inventory-action: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
}
