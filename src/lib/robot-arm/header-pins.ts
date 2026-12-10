/**
 * Physical header pin of each GPIO the arm Pi drives (2026-12-10). Fixed by the
 * Raspberry Pi's 40-pin header, not by wiring. GPIO numbers and physical pin
 * numbers are different things: the conveyor is GPIO 22 = Pin 15, never "pin 22".
 */
export const PHYSICAL_PIN_OF_GPIO: Readonly<Record<number, number>> = { 17: 11, 27: 13, 22: 15 };

export function physicalPinOf(gpio: number): number | null {
	return PHYSICAL_PIN_OF_GPIO[gpio] ?? null;
}
