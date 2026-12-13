import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { CONTROL_PLANE_PINS_CAPABILITY, controlPlanePinSet, sendControlPlanePins } from './control-plane-pins.js';

const IDENTITY = `sha256:${'a'.repeat(64)}`;

describe('control-plane pins', () => {
  it('sends the listener identities only to daemons that pin them', async () => {
    const identity = { getControlPlaneSpkiSet: vi.fn().mockResolvedValue([IDENTITY]) };
    const stream = { write: vi.fn() };

    await expect(sendControlPlanePins(stream, ['generic_relay_tunnel_v1'], identity)).resolves.toBe(false);
    await expect(sendControlPlanePins(stream, undefined, identity)).resolves.toBe(false);
    expect(stream.write).not.toHaveBeenCalled();

    await expect(sendControlPlanePins(stream, [CONTROL_PLANE_PINS_CAPABILITY], identity)).resolves.toBe(true);
    expect(stream.write).toHaveBeenCalledWith({ commandId: '', setControlPlanePins: { spkiSha256: [IDENTITY] } });
  });

  it('sends nothing when the listener identity cannot be read, so daemons keep what they hold', async () => {
    const identity = { getControlPlaneSpkiSet: vi.fn().mockRejectedValue(new Error('no certificate')) };
    const stream = { write: vi.fn() };
    await expect(controlPlanePinSet(identity)).resolves.toEqual([]);
    await expect(sendControlPlanePins(stream, [CONTROL_PLANE_PINS_CAPABILITY], identity)).resolves.toBe(false);
    expect(stream.write).not.toHaveBeenCalled();
  });
});
