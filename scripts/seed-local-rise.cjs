'use strict';
// Run only against our disposable local validator. Never accept a remote URL.
const {Connection,PublicKey,Keypair,Transaction,TransactionInstruction,sendAndConfirmTransaction}=require('@solana/web3.js');
const {createHash}=require('node:crypto');
const f=require('../node_modules/@ellipsis-labs/rise/test-fixtures/default-localnet.json');
async function main(){
 const c=new Connection('http://127.0.0.1:19799','confirmed');
 if(await c.getGenesisHash()!==process.env.LOCAL_GENESIS)throw Error('wrong local ledger');
 const keys=new Map(f.signers.map(s=>{
 const k=Keypair.fromSeed(createHash('sha256').update(f.keypairBaseSeed+'-'+s.seed).digest());
 if(k.publicKey.toBase58()!==s.pubkey)throw Error('fixture signer mismatch');return [s.seed,k];}));
 const payer=keys.get('payer');
 for(const s of f.signers.filter(s=>s.initialLamports>0)){
 const pub=new PublicKey(s.pubkey);
 const n=s.initialLamports-await c.getBalance(pub);
 if(n>0){const sig=await c.requestAirdrop(pub,n);const b=await c.getLatestBlockhash();await c.confirmTransaction({...b,signature:sig},'confirmed');}}
 for(const group of f.setupTransactions){
 const ix=group.instructions.map(i=>new TransactionInstruction({programId:new PublicKey(i.programId),keys:i.accounts.map(k=>({...k,pubkey:new PublicKey(k.pubkey)})),data:Buffer.from(i.dataBase64,'base64')}));
 // Initialization only: upstream fixture groups can exceed network packet limits.
 for(const i of ix){const tx=new Transaction({feePayer:payer.publicKey}).add(i);
 const required=new Set([payer.publicKey.toBase58(),...i.keys.filter(k=>k.isSigner).map(k=>k.pubkey.toBase58())]);
 const signers=[...keys.values()].filter(k=>required.has(k.publicKey.toBase58()));
 try{await sendAndConfirmTransaction(c,tx,signers,{commitment:'confirmed'});}catch(e){throw Error(group.name+': '+e.message);}}
 console.log('confirmed',group.name);}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
