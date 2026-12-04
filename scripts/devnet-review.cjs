'use strict';
const { readFileSync }=require('node:fs');
const { Connection }=require('@solana/web3.js');
const { DEVNET_RPC }=require('../src/venues.cjs');
const { WALLET, quoteDevnetBuy, prepareDevnetBuy, quoteDevnetSell, prepareDevnetSell, ReviewRefused }=require('../src/devnet-review.cjs');

const { rollingCoverage,quoteRollingBuy,prepareRollingBuy }=require('../src/devnet-rolling.cjs');

const hints={
  'no-reviewed-current-route':'No reviewed pool can take a new quote in this quarter. Check rolling coverage; do not substitute a different expiry.',
  'rolling-catalog-unpinned':'Load the private catalog matching the independently configured SHA-256 pin.',
  'rolling-quote-catalog-mismatch':'The reviewed catalog changed. Request a new quote explicitly.',
  'ambiguous-rolling-catalog':'Resolve the duplicate reviewed window or market before quoting.',
  'invalid-rolling-catalog':'Check the catalog schema, verified genesis and size limit.',
  'unreviewed-market':'Use a trusted operator-reviewed, quarter-hour SOL/USD catalog entry. Do not copy a market title as settlement evidence.',
  'wallet-mismatch':'Use the dedicated devnet wallet; never substitute a mainnet wallet.',
  'wrong-cluster':'Check the RPC is on Solana devnet.',
  'stale-quote':'Request a new quote; never reuse an old review or silently roll to another market.',
  'market-outside-review-window':'This window is not open for new hedge reviews. Choose a separately reviewed window.',
  'min-output-unavailable':'No current quote meets the minimum. Review price and coverage without silently loosening your limit.',
  'insufficient-yes':'Check the original hedge receipt and current YES balance. Do not trade a different market.',
  'missing-sell-account':'Restore the canonical collateral, YES and NO accounts before reviewing the sale.',
  'insufficient-musdc':'Fund the dedicated devnet wallet with test collateral or explicitly request a smaller test premium.',
  'insufficient-sol':'The dedicated wallet needs devnet SOL for the network fee and any new outcome accounts.',
  'simulation-refused':'Do not sign. Refresh market/account state and investigate the unsigned simulation.',
  'simulation-deltas-mismatch':'Do not sign. Check account activity and confirm the exact debit and outcome credit against a fresh snapshot.',
};
function json(file) { return JSON.parse(readFileSync(file,'utf8')); }
async function main() {
  const [mode,file,a,b,...extra]=process.argv.slice(2);
  const selling=mode==='sell-quote'||mode==='sell-prepare';
  const coverage=mode==='rolling-coverage', quoting=mode==='quote'||mode==='rolling-quote'||mode==='sell-quote';
  const preparing=mode==='prepare'||mode==='rolling-prepare'||mode==='sell-prepare', rolling=mode?.startsWith('rolling-');
  if (!file || extra.length || (!coverage&&!quoting&&!preparing) ||
    (coverage ? a!==undefined : preparing ? !a||b!==undefined : (!a||!/^[1-9][0-9]{0,15}$/.test(a)||!b||!/^[1-9][0-9]{0,15}$/.test(b)))) {
    console.error('Usage: devnet-review.cjs quote|rolling-quote <catalog.json> <premium-raw> <min-yes-raw> | prepare|rolling-prepare <catalog.json> <quote.json> | sell-quote <original-market.json> <yes-raw> <min-musdc-raw> | sell-prepare <original-market.json> <quote.json> | rolling-coverage <catalog.json>');
    process.exitCode=2; return;
  }
  let catalog,input;
  try {
    catalog=rolling?readFileSync(file):json(file);
    input=coverage?null:quoting?{wallet:WALLET,side:'yes',...(selling?{action:'sell',sellYesRaw:Number(a),minCashRaw:Number(b)}:{premiumRaw:Number(a),minOutputRaw:Number(b)})}:json(a);
  } catch {
    console.error(JSON.stringify({status:'refused',reason:'invalid-input-file',next:'Use readable private catalog and quote JSON files.'}));
    process.exitCode=2; return;
  }
  try {
    const pin=process.env.PM_ROLLING_CATALOG_SHA256;
    if(coverage) {
      console.log(JSON.stringify(rollingCoverage(catalog,pin),null,2));
      return;
    }
    const rpc = new Connection(process.env.PM_DEVNET_RPC || DEVNET_RPC,{
      disableRetryOnRateLimit:true,fetch:(url,opts)=>fetch(url,{...opts,signal:AbortSignal.timeout(8_000),redirect:'error'})});
    const result=await (rolling?
      (quoting?quoteRollingBuy(rpc,catalog,pin,input):prepareRollingBuy(rpc,catalog,pin,input)):
      (quoting?(selling?quoteDevnetSell:quoteDevnetBuy):(selling?prepareDevnetSell:prepareDevnetBuy))(rpc,catalog,input));
    // A prepared review is the exact hash-bound artifact consumed by the wallet.
    console.log(JSON.stringify(quoting?{...result,next:'Prepare an unsigned simulation before this quote expires.'}:result,null,2));
  } catch(e) {
    // Don't print provider bodies, logs, bearer URLs or arbitrary account strings.
    const reason=e instanceof ReviewRefused?e.code:'rpc-or-review-unavailable';
    console.error(JSON.stringify({status:'refused',reason,next:hints[reason]??'Verify RPC health and the reviewed devnet accounts; no transaction was signed or sent.'}));
    process.exitCode=1;
  }
}
main();
