import { remoteDeviceWireContract } from '@emdash/core/services/remote-control/api';
import { describe, expect, it } from 'vitest';
import { viewersContract, viewersDomain } from '@core/features/viewers/api/contract';
import { clientModeRouting } from '@core/manifests/shared/client-mode-routing';
import { desktopDomainContracts } from '@core/manifests/shared/domain-contracts';
import { maestroHostWireContract } from './host-controller';

/** Every endpoint definition in a contract, with its dotted path. */
function endpoints(contract: object, prefix = ''): Array<{ path: string; def: object }> {
  const found: Array<{ path: string; def: object }> = [];
  for (const [name, entry] of Object.entries(contract)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const path = prefix ? `${prefix}.${name}` : name;
    if (typeof (entry as { kind?: unknown }).kind === 'string') found.push({ path, def: entry });
    else found.push(...endpoints(entry as object, path));
  }
  return found;
}

// The brain lease and the relay are for the host window and owner clients only: a paired phone
// must never move the lease or publish conductor state.
describe('viewers exposure', () => {
  const viewerDefs = new Set(endpoints(viewersContract).map((endpoint) => endpoint.def));

  it('sees every viewers endpoint', () => {
    expect(viewerDefs.size).toBe(Object.keys(viewersContract).length);
  });

  it.each([
    ['remoteDeviceWireContract', remoteDeviceWireContract],
    ['maestroHostWireContract', maestroHostWireContract],
  ])('keeps viewers out of %s', (_name, contract) => {
    const listed = endpoints(contract);
    expect(listed.length).toBeGreaterThan(5);
    for (const endpoint of listed) {
      expect(viewerDefs.has(endpoint.def), endpoint.path).toBe(false);
      expect(endpoint.path.split('.'), endpoint.path).not.toContain(viewersDomain);
    }
  });

  it('is a forwarded desktop domain served by the host', () => {
    expect(desktopDomainContracts[viewersDomain]).toBe(viewersContract);
    expect(clientModeRouting[viewersDomain]).toMatchObject({ host: 'all', client: 'forward' });
  });
});
