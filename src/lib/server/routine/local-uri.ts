/** Is a MongoDB connection string a database on this machine? Used by seed scripts to refuse anything else. */

/** Hosts named in a MongoDB connection string (lower case, no port). */
export function hostsOf(uri: string): string[] {
	const m = /^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/i.exec(String(uri ?? '').trim());
	if (!m) return [];
	return m[1].split(',').map((h) => (h.startsWith('[') ? h.slice(1, h.indexOf(']')) : h.split(':')[0]).toLowerCase());
}

export function isLocalHost(host: string): boolean {
	return ['localhost', '127.0.0.1', '::1'].includes(String(host ?? '').toLowerCase());
}

/** True only when every host is localhost / 127.0.0.1 / ::1 and it is not an SRV (DNS seed list) address. */
export function isLocalUri(uri: string): boolean {
	const hosts = hostsOf(uri);
	return !/^mongodb\+srv:/i.test(String(uri ?? '').trim()) && hosts.length > 0 && hosts.every(isLocalHost);
}
