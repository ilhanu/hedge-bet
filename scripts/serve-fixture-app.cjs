#!/usr/bin/env node
'use strict';
// Serve the fixture-backed app and browser API on loopback only.
//   node scripts/serve-fixture-app.cjs [--port 43920] [--journal path] [--static app/dist]
// Fixture mode: simulated venues and chain. No network calls, no keys, no funds.
const http = require('node:http');
const path = require('node:path');
const { createFixtureVenue } = require('../src/fixture-venue.cjs');
const { createIntentCoordinator } = require('../src/browser-intents.cjs');
const { createWalletAuth } = require('../src/wallet-auth.cjs');
const { createBrowserApi } = require('../src/browser-api.cjs');

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const port = Number(arg('port', process.env.PORT ?? 43920));
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('invalid port');
const origin = `http://127.0.0.1:${port}`;
const venue = createFixtureVenue();
const coordinator = createIntentCoordinator({ venue, journalPath: arg('journal', null) });
const auth = createWalletAuth({ origin, genesis: venue.genesis });
const staticDir = path.resolve(__dirname, '..', arg('static', 'app/dist'));
const handle = createBrowserApi({ coordinator, auth, origin, venue, fixture: true, staticDir });
http.createServer(handle).listen(port, '127.0.0.1', () => console.log(`fixture app on ${origin} (static ${staticDir})`));
