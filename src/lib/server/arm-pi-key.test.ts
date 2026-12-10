import { describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: { ROBOT_ARM_API_KEY: 'pi-key-123' } }));

const { isArmPiKey } = await import('./arm-pi-key');

describe('isArmPiKey', () => {
	it("takes only the Pi's key", () => {
		expect(isArmPiKey(new Request('http://x', { headers: { 'x-api-key': 'pi-key-123' } }))).toBe(true);
		expect(isArmPiKey(new Request('http://x', { headers: { 'x-api-key': 'pi-key-124' } }))).toBe(false);
		expect(isArmPiKey(new Request('http://x', { headers: { 'x-api-key': 'pi-key-1234' } }))).toBe(false);
		expect(isArmPiKey(new Request('http://x'))).toBe(false);
	});
});
