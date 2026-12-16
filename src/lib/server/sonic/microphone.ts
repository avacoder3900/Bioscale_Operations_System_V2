/**
 * Which microphone a Sonic recording was made with (2026-12-15).
 *
 * There is one microphone, the default in `sonic_microphones` (Dayton iMM-6C).
 * New uploads store it on rawData.microphone. Older recordings without that
 * field count as made with it when they were uploaded on or after its
 * `inServiceFrom` date; anything earlier was a phone's own microphone and is
 * analyzed uncorrected.
 */
import { SonicMicrophone } from '$lib/server/db';
import type { CalibrationCurve } from './calibration';

export interface MicrophoneInfo {
	id: string;
	brand: string;
	model: string;
	serial: string;
	inServiceFrom: string;
	calibrationSha256: string;
	curve: CalibrationCurve;
}

let cache: { at: number; mic: MicrophoneInfo | null } | null = null;

function toInfo(m: any): MicrophoneInfo {
	return {
		id: m._id,
		brand: m.brand,
		model: m.model,
		serial: m.serial,
		inServiceFrom: new Date(m.inServiceFrom).toISOString(),
		calibrationSha256: m.calibration?.sha256 ?? '',
		curve: {
			refHz: m.calibration?.refHz ?? null,
			sensitivityDb: m.calibration?.sensitivityDb ?? null,
			points: (m.calibration?.points ?? []) as [number, number][]
		}
	};
}

/** The default microphone (cached 5 min), or null when none is stored. */
export async function defaultMicrophone(): Promise<MicrophoneInfo | null> {
	if (cache && Date.now() - cache.at < 300_000) return cache.mic;
	const m = (await SonicMicrophone.findOne({ isDefault: true }).lean()) as any;
	const mic = m ? toInfo(m) : null;
	cache = { at: Date.now(), mic };
	return mic;
}

/** What a new upload stores on rawData.microphone. */
export async function microphoneStamp(): Promise<{ id: string; model: string; serial: string } | null> {
	const mic = await defaultMicrophone();
	return mic ? { id: mic.id, model: `${mic.brand} ${mic.model}`, serial: mic.serial } : null;
}

/** The microphone whose calibration applies to this session, or null (phone microphone, uncorrected). */
export async function microphoneForSession(session: any): Promise<MicrophoneInfo | null> {
	const stamped = session?.results?.[0]?.rawData?.microphone?.id as string | undefined;
	if (stamped) {
		const def = await defaultMicrophone();
		if (def?.id === stamped) return def;
		const m = (await SonicMicrophone.findById(stamped).lean()) as any;
		return m ? toInfo(m) : null;
	}
	const mic = await defaultMicrophone();
	if (!mic) return null;
	const at = session?.createdAt ?? session?.startedAt;
	return at && new Date(at) >= new Date(mic.inServiceFrom) ? mic : null;
}
