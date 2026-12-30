/** The text of /app/sw.js (hub PRD 19 R6–R8). Plain browser JavaScript, served as is. */
export const SERVICE_WORKER_SOURCE = `// BIMS phone app notifications. No caching, no fetch handling.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

function safePath(value) {
	if (typeof value !== 'string' || value[0] !== '/' || value[1] === '/' || value.indexOf('\\\\') !== -1) return '/app';
	try {
		const url = new URL(value, self.location.origin);
		return url.origin === self.location.origin ? url.pathname + url.search + url.hash : '/app';
	} catch (e) {
		return '/app';
	}
}

self.addEventListener('push', (event) => {
	let data = {};
	try {
		data = event.data ? event.data.json() : {};
	} catch (e) {
		data = {};
	}
	const title = typeof data.title === 'string' && data.title ? data.title.slice(0, 60) : 'BIMS';
	const options = {
		body: typeof data.body === 'string' ? data.body.slice(0, 120) : '',
		tag: typeof data.tag === 'string' && data.tag ? data.tag : 'bims',
		data: { url: safePath(data.url) }
	};
	event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
	event.notification.close();
	const path = safePath(event.notification.data && event.notification.data.url);
	event.waitUntil(
		self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
			for (const client of list) {
				const url = new URL(client.url);
				if (url.origin === self.location.origin && (url.pathname === '/app' || url.pathname.indexOf('/app/') === 0)) {
					return client.focus().then((c) => (c && 'navigate' in c ? c.navigate(path) : undefined)).catch(() => self.clients.openWindow(path));
				}
			}
			return self.clients.openWindow(path);
		})
	);
});
`;

