'use strict';
const {Connection,PublicKey,Keypair}=require('@solana/web3.js');
const {Wallet,AnchorProvider}=require('@anchor-lang/core');
const {PmAmmClient}=require('@pm-amm/sdk');
const {getOrCreateAssociatedTokenAccount,mintTo,getAccount}=require('@solana/spl-token');
const f=require('../node_modules/@ellipsis-labs/rise/test-fixtures/default-localnet.json');
async function main(){
 const c=new Connection('http://127.0.0.1:19799','confirmed');
 if(await c.getGenesisHash()!==process.env.LOCAL_GENESIS)throw Error('wrong local ledger');
 const payer=Keypair.fromSeed(require('node:crypto').createHash('sha256').update(f.keypairBaseSeed+'-payer').digest());
 const mint=new PublicKey(f.signers.find(s=>s.name==='fakeUsdcMint').pubkey);
 const ata=await getOrCreateAssociatedTokenAccount(c,payer,mint,payer.publicKey);
 await mintTo(c,payer,mint,ata.address,payer,1000000000n);
 const client=PmAmmClient.fromProvider(new AnchorProvider(c,new Wallet(payer),{commitment:'confirmed'}),new PublicKey('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y'),mint);
 const {marketPda,signature}=await client.send.createMarket({name:'SOL downside | local integration fixture',durationSecs:900,depositUsdc:100});
 const m=await client.fetchMarket(new PublicKey(marketPda));const vault=await getAccount(c,m.vault);
 if(!vault.mint.equals(mint)||vault.amount!==100000000n||m.lZero.isZero())throw Error('seed mismatch');
 if(process.env.LOCAL_MARKET_FILE)require("node:fs").writeFileSync(process.env.LOCAL_MARKET_FILE,marketPda,{mode:0o600});
 console.log(JSON.stringify({marketPda,signature,vaultRaw:String(vault.amount)}));
}
main().catch(e=>{console.error(e.message,e.logs??'');process.exitCode=1;});
