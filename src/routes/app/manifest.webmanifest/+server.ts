/** GET /app/manifest.webmanifest — install description of the phone app (hub PRD 15 R4). */
import icon192 from '$lib/assets/app-icons/icon-192.png';
import icon512 from '$lib/assets/app-icons/icon-512.png';
import iconMaskable from '$lib/assets/app-icons/icon-maskable-512.png';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async () => {
	const manifest = {
		name: 'BIMS',
		short_name: 'BIMS',
		id: '/app',
		start_url: '/app',
		scope: '/app',
		display: 'standalone',
		orientation: 'portrait',
		background_color: '#0a0a0f',
		theme_color: '#0a0a0f',
		icons: [
			{ src: icon192, sizes: '192x192', type: 'image/png', purpose: 'any' },
			{ src: icon512, sizes: '512x512', type: 'image/png', purpose: 'any' },
			{ src: iconMaskable, sizes: '512x512', type: 'image/png', purpose: 'maskable' }
		]
	};
	return new Response(JSON.stringify(manifest), {
		headers: { 'content-type': 'application/manifest+json', 'cache-control': 'private, max-age=3600' }
	});
};
