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

// NEVER call mongoose.connect() again because the connection reads 'disconnected'.
// The driver's client reconnects by itself, and mongoose.connect() does not close
// the client it replaces: the old one keeps its pool and its monitoring sockets on
// all three nodes for the life of the process. This file used to clear connPromise
// on 'disconnected'; the always-on floor BIMS leaked a client per network drop until
// the cluster hit its 1,500-connection limit (2026-12-15).

export async function connectDB(): Promise<typeof mongoose> {
	// 1 = connected → reuse immediately, no await.
	if (mongoose.connection.readyState === 1) return mongoose;

	// In flight: await the same attempt. Settled but not connected right now: the
	// client is recovering, and the caller's query waits for a server
	// (serverSelectionTimeoutMS) or fails on its own.
	if (connPromise) return connPromise;

	const uri = process.env.MONGODB_URI;
	if (!uri) {
		throw new Error('MONGODB_URI is not set');
	}

	connPromise = mongoose
		.connect(uri, CONNECT_OPTS)
		.then((m) => {
			console.log('MongoDB connected');
			return m;
		})
		.catch((err) => {
			// The FIRST connect failed (the driver has closed that client). Reset so
			// the next request retries instead of awaiting this rejected promise.
			connPromise = null;
			throw err;
		});

	return connPromise;
}

export { mongoose };
