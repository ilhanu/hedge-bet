'use strict';
// Local worker adapter. Its row is the paper position of record for this flow;
// never dispatch a second paper fill or a public order from its result.
const {mkdirSync,lstatSync,openSync,fchmodSync,closeSync,constants}=require('node:fs');
const {join}=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {isDeepStrictEqual}=require('node:util');
const bs58=require('bs58');
const {reconcileClose}=require('./paper-devnet-close-reconcile.cjs');
const uint=n=>Number.isSafeInteger(n)&&n>=0;
const digest=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const base58=(s,bytes)=>typeof s==='string'&&s.length<=88&&
  /^[1-9A-HJ-NP-Za-km-z]+$/.test(s)&&bs58.decode(s).length===bytes;
function identity(owner,id) {
  if(!base58(owner,32)||typeof id!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(id))
    throw new Error('invalid paper position identity');
}

function openPaperDevnetCloses(directory) {
  mkdirSync(directory,{recursive:true,mode:0o700});
  const dir=lstatSync(directory);
  if(!dir.isDirectory()||dir.uid!==process.getuid()||(dir.mode&0o077)!==0)
    throw new Error('paper close directory must be private');
  const path=join(directory,'paper-devnet-closes.sqlite');
  const fd=openSync(path,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);
  try { fchmodSync(fd,0o600); } finally { closeSync(fd); }
  const db=new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=DELETE;
    PRAGMA synchronous=EXTRA;
    CREATE TABLE IF NOT EXISTS paper_positions (
      owner TEXT NOT NULL, id TEXT NOT NULL, signature TEXT NOT NULL UNIQUE,
      review_hash TEXT NOT NULL UNIQUE, binding TEXT NOT NULL, paper_lots INTEGER NOT NULL,
      closure TEXT, PRIMARY KEY(owner,id),
      CHECK ((paper_lots>0 AND closure IS NULL) OR (paper_lots=0 AND closure IS NOT NULL))
    ) STRICT;`);
  const select=db.prepare('SELECT binding, paper_lots, closure FROM paper_positions WHERE owner=? AND id=?');
  const insert=db.prepare('INSERT INTO paper_positions VALUES (?,?,?,?,?,?,NULL) ON CONFLICT(owner,id) DO NOTHING');
  const commit=db.prepare(`UPDATE paper_positions SET paper_lots=0, closure=?
    WHERE owner=? AND id=? AND paper_lots=? AND closure IS NULL`);
  function read(owner,id) {
    identity(owner,id);
    const row=select.get(owner,id);
    if(!row) throw new Error('unknown paper position');
    return row;
  }
  function bind(id, position) {
    const {owner,market,cutoff,hedgeRaw,paperLots,approvedHash,originalSignature,termsHash,open}=position;
    identity(owner,id);
    if(!base58(market,32)||!base58(originalSignature,64)||!digest(approvedHash)||!digest(termsHash)||
      !uint(cutoff)||!cutoff||typeof hedgeRaw!=='bigint'||hedgeRaw<=0n||hedgeRaw>0xffffffffffffffffn||
      !uint(paperLots)||!paperLots||!open||typeof open.marketAddress!=='string'||!open.marketAddress||
      !uint(open.slot)||!['long','short'].includes(open.side)||
      !Number.isFinite(open.quantityBase)||open.quantityBase<=0||
      !Number.isFinite(open.entryPriceUsd)||open.entryPriceUsd<=0||
      !Number.isFinite(open.entryFeeUsd)||open.entryFeeUsd<0)
      throw new Error('invalid paper close binding');
    const {marketAddress,slot,side,quantityBase,entryPriceUsd,entryFeeUsd}=open;
    const binding={owner,market,cutoff,hedgeRaw:String(hedgeRaw),paperLots,approvedHash,originalSignature,termsHash,
      open:{marketAddress,slot,side,quantityBase,entryPriceUsd,entryFeeUsd}};
    insert.run(owner,id,originalSignature,approvedHash,JSON.stringify(binding),paperLots);
    if(!isDeepStrictEqual(JSON.parse(read(owner,id).binding),binding))
      throw new Error('paper position already bound to different evidence');
    return status(owner,id);
  }
  function status(owner,id) {
    const row=read(owner,id);
    return {state:row.closure?'both-closed':'close-not-applied',paperLots:row.paper_lots,
      closure:row.closure?JSON.parse(row.closure):null};
  }
  async function advance({owner,id,intent,rpc,providers,getPaperSnapshot,settings,nowMs}) {
    if(typeof getPaperSnapshot!=='function'||!uint(nowMs)) throw new Error('paper snapshot reader and clock required');
    const row=read(owner,id);
    const binding=JSON.parse(row.binding);
    if(intent?.approvedHash!==binding.approvedHash||intent?.originalSignature!==binding.originalSignature)
      return {state:'evidence-conflict'};
    if(row.closure) return status(owner,id);
    // Detached inputs cannot be changed by callers while the receipt read awaits RPC.
    const result=await reconcileClose({rpc,providers,intent:structuredClone(intent),
      position:{...binding,hedgeRaw:BigInt(binding.hedgeRaw)},getPaperSnapshot,
      settings:structuredClone(settings),nowMs});
    if(result.action!=='close-paper-reduce-only'||result.paper?.status!=='paper-closed')
      return result;
    const {receipt,paper}=result;
    if(result.closeLots!==row.paper_lots||result.idempotencyKey!==binding.approvedHash||
      receipt.signature!==binding.originalSignature||paper.exit.quantityBase!==binding.open.quantityBase||
      paper.exit.side!==(binding.open.side==='long'?'short':'long')||
      ![paper.grossPnlUsd,paper.modeledFundingCostUsd,paper.netPaperPnlUsd].every(Number.isFinite))
      return {state:'evidence-conflict'};
    const closure={closedPaperLots:row.paper_lots,receipt,paper,paperFillAtMs:result.fillAtMs};
    // Single CAS writes the original receipt, paper effect and flat state atomically.
    // The second worker returns the winner's immutable fill, not its own quote.
    const {changes}=commit.run(JSON.stringify(closure),owner,id,row.paper_lots);
    return {...status(owner,id),applied:changes===1};
  }
  return {bind,status,advance,close:()=>db.close()};
}
module.exports={openPaperDevnetCloses};
