export interface SarifLocation {
  physicalLocation: {
    artifactLocation: { uri: string };
    region?: { startLine: number; startColumn?: number };
  };
}

export interface SarifRule {
  id: string;
  shortDescription: { text: string };
}

export interface SarifResult {
  ruleId: string;
  level: 'error' | 'warning' | 'note';
  message: { text: string };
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

const DEFAULT_INFORMATION_URI = 'https://huldoser.github.io/code-inventory/';

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function resultSortKey(result: SarifResult): {
  ruleId: string;
  uri: string;
  line: number;
  column: number;
  level: string;
  message: string;
} {
  const first = result.locations?.[0]?.physicalLocation;
  return {
    ruleId: result.ruleId,
    uri: first?.artifactLocation.uri ?? '',
    line: first?.region?.startLine ?? 0,
    column: first?.region?.startColumn ?? 0,
    level: result.level,
    message: result.message.text,
  };
}

function compareResults(a: SarifResult, b: SarifResult): number {
  const ka = resultSortKey(a);
  const kb = resultSortKey(b);
  return (
    compare(ka.ruleId, kb.ruleId) ||
    compare(ka.uri, kb.uri) ||
    ka.line - kb.line ||
    ka.column - kb.column ||
    compare(ka.level, kb.level) ||
    compare(ka.message, kb.message)
  );
}

/**
 * Merge one or more SARIF 2.1.0 logs into a single deterministic SARIF 2.1.0 document.
 * Runs sharing the same tool driver name are merged with deduplicated sorted rules and results.
 */
export function mergeSarifLogs(logs: readonly SarifLog[], fallbackVersion = '0.0.0'): SarifLog {
  const byDriver = new Map<
    string,
    {
      name: string;
      version: string;
      informationUri: string;
      rules: Map<string, SarifRule>;
      results: SarifResult[];
      seenResults: Set<string>;
    }
  >();

  for (const log of logs) {
    for (const run of log.runs) {
      const driverName = run.tool.driver.name || 'code-inventory';
      let bucket = byDriver.get(driverName);
      if (!bucket) {
        bucket = {
          name: driverName,
          version: run.tool.driver.version || fallbackVersion,
          informationUri: run.tool.driver.informationUri || DEFAULT_INFORMATION_URI,
          rules: new Map(),
          results: [],
          seenResults: new Set(),
        };
        byDriver.set(driverName, bucket);
      }
      for (const rule of run.tool.driver.rules) {
        if (!bucket.rules.has(rule.id)) {
          bucket.rules.set(rule.id, rule);
        }
      }
      for (const result of run.results) {
        const key = JSON.stringify(result);
        if (!bucket.seenResults.has(key)) {
          bucket.seenResults.add(key);
          bucket.results.push(result);
        }
      }
    }
  }

  const runs: SarifRun[] = Array.from(byDriver.values())
    .sort((a, b) => compare(a.name, b.name))
    .map((bucket) => ({
      tool: {
        driver: {
          name: bucket.name,
          version: bucket.version,
          informationUri: bucket.informationUri,
          rules: Array.from(bucket.rules.values()).sort((a, b) => compare(a.id, b.id)),
        },
      },
      results: [...bucket.results].sort(compareResults),
    }));

  if (runs.length === 0) {
    runs.push({
      tool: {
        driver: {
          name: 'code-inventory',
          version: fallbackVersion,
          informationUri: DEFAULT_INFORMATION_URI,
          rules: [],
        },
      },
      results: [],
    });
  }

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs,
  };
}
