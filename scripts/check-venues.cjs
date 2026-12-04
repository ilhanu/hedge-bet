'use strict';

const { readPhoenixPaper, connectPmDevnet } = require('../src/venues.cjs');

async function main() {
  const symbol = process.argv[2] ?? 'SOL';
  const [perp, pm] = await Promise.all([readPhoenixPaper({ symbol, side: 'long', quantityBase: 1 }), connectPmDevnet(process.env.PM_DEVNET_RPC)]);
  console.log(JSON.stringify({ perp, pm: await pm.checkProgram() }, null, 2));
}

main().catch((err) => {
  // Avoid logging errors containing a configured RPC URL or key.
  if (!process.env.PM_DEVNET_RPC) console.error(err.message);
  else console.error('Venue check failed: verify the custom devnet RPC and Phoenix availability.');
  process.exitCode = 1;
});
