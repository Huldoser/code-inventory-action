import { type ActionReport, type FailGate } from './comment.ts';
export interface ScanInputs {
    directory: string;
    baseRef: string;
    headRef: string;
    config: string;
    noConfig: boolean;
    skipTypecheck: boolean;
    checkBoundaries: boolean;
    checkCycles: boolean;
    checkDeps: boolean;
    boundariesBaseline: string;
    cyclesBaseline: string;
    depsBaseline: string;
    sarif: boolean;
    failOn: FailGate[];
    timeoutMinutes: number;
}
export interface ScanEnvironment {
    codeInventoryBin?: string;
    reportDir: string;
    eventPath?: string;
    githubBaseRef?: string;
    githubOutput?: string;
    githubStepSummary?: string;
}
/** Resolve the code-inventory CLI path from an explicit override or the locked dependency. */
export declare function resolveCodeInventoryBin(override?: string): string;
/**
 * Execute `scan` mode: run `code-inventory` once to produce a scratch `inventory.json`,
 * execute fast `--from` queries, merge SARIF 2.1.0 output, render report.json and comment.md,
 * and write GITHUB_OUTPUT and GITHUB_STEP_SUMMARY.
 */
export declare function runScan(inputs: ScanInputs, env: ScanEnvironment): ActionReport;
