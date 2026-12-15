import mongoose from 'mongoose';

// Use process.env directly so this module can be imported from non-SvelteKit
// contexts (test scripts, CLI tools). In SvelteKit production runtime,
// process.env is populated identically to $env/dynamic/private — both are
// thin wrappers over Node's process.env on Vercel.

// Cache the connection PROMISE, not a boolean. On a cold serverless start a
// single page refresh fires several requests in parallel (layout load + page
// load + any API calls); caching the in-flight promise makes them all await the
// SAME mongoose.connect() instead of each racing their own. The cache survives
// module reuse across warm invocations.
let connPromise: Promise<typeof mongoose> | null = null;

// ~155 models each fired createCollection + createIndexes on every cold start,
// competing with the first requests for the 10-socket pool (PERF-01 BM-05).
// Indexes are created deliberately: after adding a `schema.index()`, run
// `npx tsx --tsconfig tsconfig.json scripts/ensure-indexes.ts --apply`.
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

const CONNECT_OPTS: mongoose.ConnectOptions = {
	// Atlas SRV DNS lookup + cold TLS handshake can exceed 5s on a cold start;
	// 5s produced intermittent "Server selection timed out" 500s.
	serverSelectionTimeoutMS: 15000,
	connectTimeoutMS: 15000,
	// Was 10000 — far too aggressive. A socket idle >10s between serverless
	// invocations got killed mid-use, surfacing as "connection closed" 500s.
	socketTimeoutMS: 45000,
	maxPoolSize: 10,
	// Serverless: don't pin idle sockets open (Atlas reaps them, leaving a stale
	// pool entry). Recycle anything idle past a minute.
	minPoolSize: 0,
	maxIdleTimeMS: 60000,
	// Names this process in Atlas's connection list ($currentOp), so a connection
	// build-up can be traced to the floor iMac, Vercel or a workstation.
	appName: process.env.VERCEL
		? `bims-vercel-${process.env.VERCEL_ENV ?? 'unknown'}`
		: process.env.BIMS_ROLE === 'floor'
			? 'bims-floor'
			: 'bims-local'
};

// Connection leak (2026-12-15): Atlas hit its 1,500-connection limit, 1,377 of
// them from the lab's address and nearly all idle monitoring sockets. Cause:
// these listeners used to clear the cached promise on 'disconnected' / 'error',
// so the next request called mongoose.connect() again. On a disconnected
// connection mongoose builds a NEW MongoClient and drops the old one without
// closing it; the old client reconnects by itself and keeps its sockets open
// forever. Every Wi-Fi or Starlink blip on a long-running server (the floor
// Mac's vite dev) left one more client behind.
//
// Now: once connected, never connect again. The driver reconnects the same
// client by itself and mongoose holds queries until it is back. Only a failed
// FIRST connect is retried, after closing that failed client.
// The flag lives on globalThis so a dev-server hot reload of this module
// cannot forget that the shared mongoose connection already has a client.
const OPENED = Symbol.for('bims.db.connection-opened');
const g = globalThis as { [OPENED]?: boolean };

mongoose.connection.on('disconnected', () => {
	console.warn('MongoDB disconnected; the driver is reconnecting');
});
// 'close' only fires on an explicit close (a script's mongoose.disconnect(), or
// the failed-connect cleanup below): that client is gone, so a later
// connectDB() opens a new one.
mongoose.connection.on('close', () => {
	g[OPENED] = false;
	connPromise = null;
});

export async function connectDB(): Promise<typeof mongoose> {
	// 1 = connected → reuse immediately, no await.
	if (mongoose.connection.readyState === 1) return mongoose;

	// Connected before: the same client is reconnecting by itself. Calling
	// connect() again would start a second client and leak the first.
	if (g[OPENED]) return mongoose;

	// A connect is already in flight (this request or a concurrent one) →
	// await the same promise rather than starting another.
	if (connPromise) return connPromise;

	const uri = process.env.MONGODB_URI;
	if (!uri) {
		throw new Error('MONGODB_URI is not set');
	}

	connPromise = mongoose
		.connect(uri, CONNECT_OPTS)
		.then((m) => {
			g[OPENED] = true;
			console.log('MongoDB connected');
			return m;
		})
		.catch(async (err) => {
			// Close the failed client, then reset so the NEXT request retries
			// from scratch instead of every caller awaiting this rejection.
			await mongoose.connection.close(true).catch(() => {});
			connPromise = null;
			throw err;
		});

	return connPromise;
}

export { mongoose };
