'use strict';
// Local operator only: consumes an independently approved review, signs but never sends.
const { readFileSync, lstatSync, writeFileSync } = require('node:fs');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { createServer } = require('node:http');
const { homedir } = require('node:os');
const { join, basename } = require('node:path');
const { Connection, PublicKey } = require('@solana/web3.js');
const { makeDevnetProvisionSigner } = require('../src/devnet-provision-sign.cjs');
const { makeDevnetTestSwapSigner } = require('../src/devnet-test-swap-sign.cjs');
const { openDevnetProvisionIntents } = require('../src/devnet-provision-intent.cjs');
const { DEVNET_RPC } = require('../src/venues.cjs');
const { WALLET } = require('../src/devnet-review.cjs');

const host = '127.0.0.1:43917', origin = 'http://'+host;
function privateDirectory(dir) {
  const f = lstatSync(dir);
  if (!f.isDirectory() || f.uid !== process.getuid() || (f.mode & 0o077)) throw Error('Private directory required');
}
function signInSavedBrowser(bytes, {signal}) {
  const profile = join(homedir(),'.local/share/hedge-bet/devnet-wallet');
  privateDirectory(profile);
  const nonce = randomBytes(24).toString('hex'), path = '/sign/'+nonce;
  const html = readFileSync(join(__dirname,'devnet-provision-browser.html'),'utf8')
    .replace('NONCE',nonce).replace('PACKET',Buffer.from(bytes).toString('base64'))
    .replace('PAYER',new PublicKey(WALLET).toBuffer().toString('base64'));
  return new Promise((resolve,reject) => {
    let child, served = false, done = false;
    const finish = (error,packet) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort',cancel);
      child?.kill();
      server.close();
      server.closeAllConnections();
      if (error) reject(error); else resolve(packet);
    };
    const cancel = () => finish(Error('Wallet session ended'));
    const server = createServer((req,res) => {
      res.setHeader('Cache-Control','no-store');
      res.setHeader('Referrer-Policy','no-referrer');
      if (done || req.url !== path || req.headers.host !== host) {res.writeHead(404).end(); return;}
      if (req.method === 'GET' && !served) {
        served = true;
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':
          "default-src 'none'; script-src 'nonce-"+nonce+"'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"});
        res.end(html);
      } else if (req.method === 'POST' && served && req.headers.origin === origin) {
        let data = '';
        req.setEncoding('ascii');
        req.on('data',chunk => {
          data += chunk;
          if (data.length > 1644) req.destroy();
        });
        req.on('end',() => {
          const packet = Buffer.from(data,'base64');
          if (packet.length !== bytes.length || packet.toString('base64') !== data) {
            res.writeHead(400).end();
            finish(Error('Wallet reply invalid'));
          } else res.writeHead(204).end(() => finish(null,packet));
        });
        req.on('error',() => finish(Error('Wallet response interrupted')));
      } else res.writeHead(404).end();
    });
    const timer = setTimeout(()=>finish(Error('Wallet browser timed out')),10_000);
    server.on('error',()=>finish(Error('Could not bind saved wallet origin')));
    signal.addEventListener('abort',cancel,{once:true});
    server.listen(43917,'127.0.0.1',() => {
      if (done || signal.aborted) {cancel(); return;}
      child = spawn(process.env.HEDGE_BET_CHROMIUM || '/opt/google/chrome/google-chrome',[
        '--headless','--no-first-run','--disable-background-networking','--disable-background-mode',
        '--user-data-dir='+profile,origin+path,
      ],{stdio:'ignore'});
      child.on('error',()=>finish(Error('Could not launch wallet browser')));
      child.on('exit',()=>finish(Error('Wallet browser exited')));
    });
  });
}
async function main() {
  const args=process.argv.slice(2);
  const swap=args[0]==='--swap';
  const [reviewPath,approvedHash,outDir,...extra] = swap?args.slice(1):args;
  if (extra.length || !reviewPath || !/^[a-f0-9]{64}$/.test(approvedHash ?? '') || !outDir)
    throw Error('Usage: node scripts/sign-devnet-test-provision.cjs [--swap] REVIEW_JSON INDEPENDENTLY_APPROVED_SHA256 PRIVATE_OUTPUT_DIR');
  privateDirectory(outDir);
  const stat = lstatSync(reviewPath);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 8192)
    throw Error('Private bounded review file required');
  const artifact = JSON.parse(readFileSync(reviewPath,'utf8'));
  const rpc = new Connection(DEVNET_RPC,{commitment:'confirmed',disableRetryOnRateLimit:true,
    fetch:(url,opts)=>fetch(url,{...opts,signal:AbortSignal.timeout(5000)})});
  const controller = new AbortController();
  const session = {account:WALLET,chain:'solana:devnet',signal:controller.signal};
  const options={wallet:{session:()=>session,signTransaction:signInSavedBrowser},rpc};
  let packet;
  if(swap) {
    const directory=join(__dirname,'..','.lab','devnet-provision-intents');
    if(!lstatSync(join(directory,'devnet-provisions.sqlite'),{throwIfNoEntry:false}))
      throw Error('verified finalized provisioning required');
    const provisionStore=openDevnetProvisionIntents(directory);
    try { packet=await makeDevnetTestSwapSigner({...options,provisionStore})(artifact,approvedHash); }
    finally { provisionStore.close(); }
  } else packet=await makeDevnetProvisionSigner(options)(artifact,approvedHash);
  const output = join(outDir,(swap?'swap-':'provision-')+approvedHash+'.packet');
  writeFileSync(output,packet,{flag:'wx',mode:0o600});
  console.log(JSON.stringify({status:'signed-only',cluster:'devnet',testOnly:true,file:basename(output)}));
}
if (require.main === module) main().catch(error=>{
  // Do not leak signed bytes, filesystem paths or network details on failure.
  if (error.code && !Object.hasOwn(error,'cause')) console.error('Sign-only review refused:',error.code);
  else console.error('Sign-only review refused; check the exact approval, lifetime and private input paths.');
  process.exitCode = 1;
});
