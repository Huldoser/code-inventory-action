export interface SarifLocation {
    physicalLocation: {
        artifactLocation: {
            uri: string;
        };
        region?: {
            startLine: number;
            startColumn?: number;
        };
    };
}
export interface SarifRule {
    id: string;
    shortDescription: {
        text: string;
    };
}
export interface SarifResult {
    ruleId: string;
    level: 'error' | 'warning' | 'note';
    message: {
        text: string;
    };
    locations?: SarifLocation[];
}
export interface SarifRun {
    tool: {
        driver: {
            name: string;
            version: string;
            informationUri: string;
            rules: SarifRule[];
        };
    };
    results: SarifResult[];
}
export interface SarifLog {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json';
    version: '2.1.0';
    runs: SarifRun[];
}
/**
 * Merge one or more SARIF 2.1.0 logs into a single deterministic SARIF 2.1.0 document.
 * Runs sharing the same tool driver name are merged with deduplicated sorted rules and results.
 */
export declare function mergeSarifLogs(logs: readonly SarifLog[], fallbackVersion?: string): SarifLog;
