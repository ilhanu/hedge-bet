// Resolve hedge markets from the Pyth SOL/USD price at expiry.
//
//   node ops/resolve.mjs [--market <address>] [--send]                 # all catalog markets that are due
//   node ops/resolve.mjs --market <address> --price 57.12 --source <url> --send   # manual override
//
// Rule (shown in the app): YES wins if SOL/USD < strike at the market's end time, else NO.
// The price comes from Pyth's sponsored SOL/USD feed account on Solana. Run this on a 1-minute
// timer: it only accepts a price published in [endTs, endTs + MAX_LAG], so a late run refuses
// to guess and asks for a manual --price with evidence instead.
import { args, operator, pm, run, toKit, web3, readCatalog, rpc, chainNow } from './lib.mjs';

const PYTH_SOL_USD = '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE';
const SOL_USD_FEED = 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';
const MAX_LAG = 300;          // seconds after endTs a price may be published
const MAX_CONF = 0.005;       // refuse if the confidence interval is wider than 0.5% of price

/** Decode Pyth PriceUpdateV2 (pull oracle receiver account). */
export function decodePyth(b) {
  let o = 8 + 32;
  const level = b[o]; o += level === 0 ? 2 : 1;
  const feed = b.subarray(o, o + 32).toString('hex'); o += 32;
  const price = b.readBigInt64LE(o); o += 8;
  const conf = b.readBigUInt64LE(o); o += 8;
  const expo = b.readInt32LE(o); o += 4;
  const publishTime = Number(b.readBigInt64LE(o));
  return { verified: level === 1, feed, price: Number(price) * 10 ** expo, conf: Number(conf) * 10 ** expo, publishTime };
}

async function pyth() {
  const { value } = await rpc.getAccountInfo(PYTH_SOL_USD, { encoding: 'base64' }).send();
  return decodePyth(Buffer.from(value.data[0], 'base64'));
}

const a = args();
const op = await operator();
const catalog = readCatalog();
const targets = a.market ? catalog.filter((e) => e.address === a.market) : catalog;
if (a.market && !targets.length) { console.error('market not in catalog'); process.exit(1); }
const markets = await pm.fetchMarkets(targets.map((e) => e.address));
const now = await chainNow();

for (const m of markets) {
  const e = targets.find((x) => x.address === m.address);
  if (m.resolved) continue;
  if (m.endTs > now) { if (a.market) console.log(m.name, 'not due until', new Date(m.endTs * 1000).toISOString()); continue; }
  if (m.authority !== op.address) { console.error(m.address, 'authority is', m.authority, '- not this operator'); continue; }
  let price, evidence;
  if (a.price) {
    if (!a.source) { console.error('--price needs --source <url or note>'); process.exit(1); }
    price = Number(a.price); evidence = 'manual: ' + a.source;
  } else {
    const p = await pyth();
    const lag = p.publishTime - m.endTs;
    if (p.feed !== SOL_USD_FEED || !p.verified) { console.error('unexpected Pyth account state'); process.exit(1); }
    if (lag < 0 || lag > MAX_LAG) { console.error(m.name, '@', m.address, ': Pyth price is', lag, 's from expiry (allowed 0..' + MAX_LAG + '). Resolve manually with --price/--source.'); continue; }
    if (p.conf / p.price > MAX_CONF) { console.error(m.name, ': Pyth confidence too wide', p.conf); continue; }
    price = p.price; evidence = 'pyth ' + PYTH_SOL_USD + ' publish_time ' + p.publishTime;
  }
  const side = price < e.strike ? 'yes' : 'no';
  console.log({ market: m.address, name: m.name, strike: e.strike, price, side, evidence });
  const ix = toKit(await pm.client.ix.resolveMarket({ signer: new web3.PublicKey(op.address), market: new web3.PublicKey(m.address), side }));
  await run('resolve ' + m.name, [ix], op, { send: !!a.send, units: 200_000 });
}
