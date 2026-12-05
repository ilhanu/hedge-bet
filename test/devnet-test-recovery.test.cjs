'use strict';
const assert=require('node:assert/strict');
const { test }=require('node:test');
const { mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync }=require('node:fs');
const { tmpdir }=require('node:os');
const { join }=require('node:path');
const { DatabaseSync }=require('node:sqlite');
const { recoverTestIntent, readProvisionPreflight, readTestSwapPreflight }=require('../src/devnet-test-recovery.cjs');

test('offline test intent lookup creates nothing and rejects unsafe paths or inexact digests', t=>{
  const dir=mkdtempSync(join(tmpdir(),'hedge-recover-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const digest='a'.repeat(64);
  assert.equal(recoverTestIntent(dir,'provision',digest).state,'not-recorded');
  assert.equal(recoverTestIntent(dir,'swap',digest).state,'not-recorded');
  assert.deepEqual(readdirSync(dir),[]);
  assert.throws(()=>recoverTestIntent(dir,'swap',digest.slice(1)),/exact review digest/);
  const child=join(dir,'devnet-test-swap-intents');
  mkdirSync(child,{mode:0o700});
  symlinkSync('/missing',join(child,'devnet-test-swaps.sqlite'));
  assert.throws(()=>recoverTestIntent(dir,'swap',digest),/private test intent database/);
});

test('provision preflight is offline and does not create its journal', t=>{
  const dir=mkdtempSync(join(tmpdir(),'hedge-preflight-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  assert.deepEqual(readProvisionPreflight(dir),{state:'no-local-blocker',cluster:'devnet',testOnly:true});
  assert.deepEqual(readdirSync(dir),[]);
  const child=join(dir,'devnet-provision-intents'), file=join(child,'devnet-provisions.sqlite');
  mkdirSync(child,{mode:0o700});
  symlinkSync('/missing',file);
  assert.throws(()=>readProvisionPreflight(dir),/private test intent database/);
});

test('provision preflight refuses a corrupt journal or conflicting original attempts', t=>{
  const dir=mkdtempSync(join(tmpdir(),'hedge-preflight-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const child=join(dir,'devnet-provision-intents'), file=join(child,'devnet-provisions.sqlite');
  mkdirSync(child,{mode:0o700});
  writeFileSync(file,Buffer.alloc(0),{mode:0o600});
  assert.throws(()=>readProvisionPreflight(dir),/no such table/);
  const db=new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE provisions(signature TEXT, armed_ms INTEGER, seen INTEGER, terminal TEXT);
      INSERT INTO provisions VALUES('one',1,0,NULL),('two',2,0,NULL);`);
  } finally { db.close(); }
  assert.throws(()=>readProvisionPreflight(dir),/multiple original provisions/);
});

test('swap preflight requires exact signatures, creates no journal and rejects unsafe paths', t=>{
  const dir=mkdtempSync(join(tmpdir(),'hedge-swap-preflight-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const signature=require('bs58').encode(Buffer.alloc(64,7));
  assert.equal(readTestSwapPreflight(dir,'buy',signature).state,'no-local-blocker');
  assert.equal(readTestSwapPreflight(dir,'sell',signature).state,'verified-test-buy-required');
  assert.throws(()=>readTestSwapPreflight(dir,'buy','Z'.repeat(64)),/original signature required/);
  assert.throws(()=>readTestSwapPreflight(dir,'claim',signature),/test swap action/);
  assert.deepEqual(readdirSync(dir),[]);
  const child=join(dir,'devnet-test-swap-intents');
  mkdirSync(child,{mode:0o700});
  symlinkSync('/missing',join(child,'devnet-test-swaps.sqlite'));
  assert.throws(()=>readTestSwapPreflight(dir,'buy',signature),/private test intent database/);
});
