'use strict';
// Local preview only. Fail closed if there is no reviewed operator configuration.
const {readFileSync}=require('node:fs');
const {setTimeout:sleep}=require('node:timers/promises');
const {quoteService}=require('../src/quote-service.cjs');
const {phoenixTape}=require('../src/phoenix-tape.cjs');
const {connectPmDevnet}=require('../src/venues.cjs');
async function main(){
 const s=JSON.parse(readFileSync(process.argv[2],'utf8'));
 if(!s.approvedMarket||!s.event||s.symbol!=='SOL'||s.event.observationTs%900!==0||
   s.approvedMarket.tradeEndTs!==s.event.observationTs)throw Error('Reviewed quarter-hour SOL market terms required');
 const port=Number(process.env.PORT??43918);
 if(!Number.isInteger(port)||port<1||port>65535)throw Error('Invalid port');
 const venue=await connectPmDevnet(process.env.PM_DEVNET_RPC);
 const svc=quoteService(s,venue);
 const ac=new AbortController();const stop=()=>ac.abort();
 process.once('SIGINT',stop);process.once('SIGTERM',stop);
 const delay=ms=>sleep(ms,undefined,{signal:ac.signal}).catch(()=>{});
 await new Promise((ok,no)=>svc.server.once('error',no).listen(port,'127.0.0.1',ok));
 console.log('Read-only quotes on loopback port',port);
 try{await Promise.all([
  (async()=>{while(!ac.signal.aborted){await svc.refresh();await delay(1000);}})(),
  (async()=>{while(!ac.signal.aborted){const epoch=svc.reset();try{
   for await(const tape of phoenixTape({symbol:s.symbol,signal:ac.signal,minIntervalMs:0,maxAgeMs:s.maxBookAgeMs}))svc.book(epoch,tape);
  }catch{if(!ac.signal.aborted)console.error('Book stream unavailable');}finally{svc.reset();}await delay(1000);}})()
 ]);}finally{svc.server.close();}
}
main().catch(e=>{console.error(process.env.PM_DEVNET_RPC?'Quote service failed':e.message);process.exitCode=1;});
