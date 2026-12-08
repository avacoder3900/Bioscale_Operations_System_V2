import { describe, it, expect } from 'vitest';
import { applyPinsToDefs, isArmStageProtocol, type PinnedDefinition } from './arm-line-pins';

const pin = (loadName: string, y: number): PinnedDefinition => ({
	loadName,
	namespace: 'custom_beta',
	version: 1,
	definition: { wells: { A1: { x: 14.38, y, z: 21.62 } } },
	pinnedAt: null
});

describe('arm-line pins', () => {
	it('an arm-stage .py is the one that declares arm_cart_x', () => {
		expect(isArmStageProtocol('parameters.add_float(variable_name="arm_cart_x", display_name="Cart X")')).toBe(true);
		expect(isArmStageProtocol(new TextEncoder().encode('variable_name="arm_cart_x"'))).toBe(true);
		expect(isArmStageProtocol('protocol.load_labware("cosmasanddamian_96_tiprack_20ul", 11)')).toBe(false);
		expect(isArmStageProtocol(null)).toBe(false);
	});

	it('swaps only the pinned load names, keeping the row', () => {
		const defs = [
			{ loadName: 'cosmasanddamian_96_tiprack_20ul', fileName: 'tips.json', definition: { wells: { A1: { x: 14.38, y: 99, z: 21.62 } } } },
			{ loadName: 'custom_2ml_24_tube_rack', fileName: 'tubes.json', definition: { wells: {} } }
		];
		const out = applyPinsToDefs(defs, new Map([['cosmasanddamian_96_tiprack_20ul', pin('cosmasanddamian_96_tiprack_20ul', 75.74)]]));
		expect(out[0]?.definition?.wells?.A1?.y).toBe(75.74);
		expect(out[0]?.fileName).toBe('tips.json');
		expect(out[1]).toBe(defs[1]);
		expect(defs[0]?.definition?.wells?.A1?.y).toBe(99);
	});

	it('no pins: the same array back', () => {
		const defs = [{ loadName: 'x', definition: {} }];
		expect(applyPinsToDefs(defs, new Map())).toBe(defs);
	});
});
