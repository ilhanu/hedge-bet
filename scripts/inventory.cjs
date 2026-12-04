'use strict';
// Operator research: a single finalized bank, never a request-path scan.
const {Connection,PublicKey}=require('@solana/web3.js');
const {BorshAccountsCoder,convertIdlToCamelCase}=require('@anchor-lang/core');
const {decodeName,deriveMarketPda}=require('@pm-amm/sdk');
const {appendEvent}=require('../src/journal.cjs');
const {exactQuarterWindow,WINDOW_SECONDS}=require('../src/factory-window.cjs');
const idl=require('@pm-amm/sdk/idl/pm_amm.json');
const program=new PublicKey('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y');
const mint='3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ';
const args=process.argv.slice(2);
const listModes=new Set(['--list-sol','--list-all','--list-aligned','--list-open-900']);
if(args.length>1||(args.length===1&&!listModes.has(args[0]))) {
 console.error('Usage: node scripts/inventory.cjs [--list-sol|--list-all|--list-aligned|--list-open-900]');
 process.exit(2);
}
const mode=args[0];
const chosen='FEv8FHSuhENCSXQm7ZGk7N7SahUmBhZtNaTQDVuWAcau';
(async()=>{
 const c=new Connection(process.env.PM_DEVNET_RPC||'https://api.devnet.solana.com',{
   commitment:'finalized',disableRetryOnRateLimit:true,
   fetch:(url,opts)=>fetch(url,{...opts,signal:AbortSignal.timeout(20000)})
 });
 const genesis=await c.getGenesisHash();
 if(genesis!=='EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG') throw Error('wrong cluster');
 const {context:{slot},value}=await c.getProgramAccounts(program,{withContext:true,filters:[{dataSize:443}]});
 const now=await c.getBlockTime(slot); if(!Number.isSafeInteger(now)) throw Error('missing block time');
 const coder=new BorshAccountsCoder(convertIdlToCamelCase(idl));
 const counts={accounts:value.length,standaloneMusdc:0,openSeeded:0,solTitle:0,exact900:0,aligned900:0,
   retainedExact900:0,retainedAligned900:0,retainedAligned900SolTitle:0};
 let selected;
 const candidates=[];
 const rows=value.map(({pubkey,account})=>{
 const address=pubkey.toBase58(),raw=account.data.toString('base64');
 if(account.executable||!account.owner.equals(program)||account.data.length!==443) throw Error('unexpected market account');
 const m=coder.decode('market',account.data),name=decodeName(m.name),start=m.startTs.toNumber(),end=m.endTs.toNumber();
 if(deriveMarketPda(program,BigInt(m.marketId.toString())).equals(pubkey)&&m.collateralMint.toBase58()===mint&&m.group.equals(PublicKey.default)){
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<=0||end<=start) throw Error('unexpected market window');
    counts.standaloneMusdc++;
    const solTitle=/\bSOL\b/i.test(name), exactDuration=end-start===WINDOW_SECONDS, aligned=exactQuarterWindow(start,end);
    if(mode) {
      const seeded=!m.lZero.isZero();
      const status=m.resolved||m.winningSide?'resolved':now>=end?'expired':now<start?'scheduled':seeded?'open':'unseeded';
      const solName=/\b(?:SOL|Solana)\b/i.test(name);
      const match = mode==='--list-all' || (solName && (
        mode==='--list-sol' || (mode==='--list-aligned' && aligned) ||
        (mode==='--list-open-900' && status==='open' && exactDuration)));
      if(match) candidates.push({address,name,authority:m.authority.toBase58(),startTs:start,endTs:end,durationSec:end-start,
        quarterAligned:aligned,status,seeded,terms:'unreviewed'});
    }
    if(exactDuration) counts.retainedExact900++;
    if(aligned) {
      counts.retainedAligned900++;
      if(solTitle) counts.retainedAligned900SolTitle++;
    }
    if(!m.resolved&&!m.winningSide&&!m.lZero.isZero()&&start<=now&&now<end){
      counts.openSeeded++;
      if(solTitle) {
        counts.solTitle++;
        if(exactDuration) counts.exact900++;
        if(aligned) counts.aligned900++;
      }
    }
 }
 if(address===chosen)selected={name,start,end,authority:m.authority.toBase58(),vault:m.vault.toBase58(),resolved:m.resolved,winningSide:m.winningSide,yes:m.yesMint.toBase58(),no:m.noMint.toBase58()};
 return {address,raw};
 });
 const id=appendEvent('.lab/inventory.jsonl','market-inventory',{genesis,program:program.toBase58(),mint,slot,now,rows,counts,selected,layoutBytes:443});
 if(mode) {
   const order={open:0,scheduled:1,unseeded:2,expired:3,resolved:4};
   candidates.sort((a,b)=>order[a.status]-order[b.status]||
     (a.status==='open'||a.status==='scheduled'?a.endTs-b.endTs:b.endTs-a.endTs)||
     a.address.localeCompare(b.address));
   console.log(JSON.stringify({id,cluster:'devnet',genesis,slot,asOfTs:now,layoutBytes:443,
     mint,program:program.toBase58(),filter:mode.slice(7),matched:candidates.length,counts,markets:candidates},null,2));
   return;
 }
 console.log({id,slot,now,counts,selected});
 if(selected){const vault=await c.getTokenAccountBalance(new PublicKey(selected.vault),'finalized');
 const history=await c.getSignaturesForAddress(new PublicKey(chosen),{limit:100},'finalized');
 appendEvent('.lab/inventory.jsonl','selected-market-followup',{id,chosen,vault,history});
 console.log({vault,signaturesReturned:history.length,memos:history.map(x=>x.memo).filter(Boolean)});}
})().catch(e=>{console.error(process.env.PM_DEVNET_RPC?'Inventory failed with configured devnet RPC.':e.message);process.exitCode=1});
