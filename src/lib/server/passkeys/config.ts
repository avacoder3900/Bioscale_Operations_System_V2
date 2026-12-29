/**
 * The WebAuthn relying party (PRD 02 R18, R23): id = the BIMS host name, origin
 * checked exactly.
 *
 * BIMS_BASE_URL names the deployed host. When the request arrives on that host it is
 * used as is. A request on `localhost` (the dev server on the Mini) uses its own
 * origin instead, because a passkey only works on the host it was registered on and
 * `localhost` is a valid WebAuthn origin. With no BIMS_BASE_URL the request's origin
 * is used. Any other host gets BIMS_BASE_URL's values, so its ceremonies fail the
 * exact origin check rather than register a passkey for an unknown host.
 *
 * `127.0.0.1` is not usable: browsers refuse an IP address as a relying-party id.
 */
export type RelyingParty = { rpID: string; origin: string; rpName: string };

export const RP_NAME = 'BIMS';
const LOCAL_HOSTS = new Set(['localhost']);

export function relyingParty(requestUrl: URL, baseUrl: string | undefined = process.env.BIMS_BASE_URL): RelyingParty {
	let base: URL | null = null;
	try {
		base = baseUrl ? new URL(baseUrl) : null;
	} catch {
		base = null;
	}
	const fromRequest = { rpID: requestUrl.hostname, origin: requestUrl.origin, rpName: RP_NAME };
	if (!base) return fromRequest;
	if (LOCAL_HOSTS.has(requestUrl.hostname)) return fromRequest; // any dev port
	return { rpID: base.hostname, origin: base.origin, rpName: RP_NAME };
}
