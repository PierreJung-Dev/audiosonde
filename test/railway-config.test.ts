import { describe, expect, it } from 'vitest';
import { createRailwayContext, project, type ServiceNode } from 'railway/iac';
import program from '../.railway/railway.js';
import { loadConfig } from '../src/config.js';
import { CALLBACK_ATTEMPTS } from '../src/pipeline/callback.js';

/** Guards the deployment settings that silently lose jobs when they drift. */
async function engineService(): Promise<ServiceNode> {
  const definition = await program(createRailwayContext({ environment: 'production' }), project);
  const nodes = (definition.resources ?? []) as unknown as ServiceNode[];
  expect(nodes).toHaveLength(1);
  return nodes[0] as ServiceNode;
}

function literalEnv(node: ServiceNode): Record<string, string> {
  const variables = (node.variables ?? {}) as Record<string, { type: string; value: unknown }>;
  return Object.fromEntries(
    Object.entries(variables)
      .filter(([, v]) => v.type === 'literal')
      .map(([name, v]) => [name, String(v.value)]),
  );
}

describe('.railway/railway.ts', () => {
  it('runs exactly one always-on replica, health-checked on /readyz', async () => {
    const { deploy } = await engineService();
    expect(deploy?.multiRegionConfig).toEqual({ 'europe-west4-drams3a': { numReplicas: 1 } });
    expect(deploy?.sleepApplication).toBe(false);
    expect(deploy?.restartPolicyType).toBe('ALWAYS');
    expect(deploy?.healthcheckPath).toBe('/readyz');
  });

  it('drains long enough for a worst-case job and its callback retries', async () => {
    const node = await engineService();
    const config = loadConfig({ ...literalEnv(node), AUDIOSONDE_SECRET: 'test' });
    const backoffSeconds = 2 ** (CALLBACK_ATTEMPTS - 1) - 1;
    const worstCase = config.jobTimeoutMs / 1000 + CALLBACK_ATTEMPTS * 30 + backoffSeconds;
    expect(node.deploy?.drainingSeconds).toBeGreaterThanOrEqual(worstCase);
  });

  it('never carries a literal secret', async () => {
    expect(literalEnv(await engineService())).not.toHaveProperty('AUDIOSONDE_SECRET');
  });
});
