'use strict';
// Local recovery when the process stopped before displaying the signature.
const { lstatSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const bs58 = require('bs58');
const { WALLET } = require('./devnet-review.cjs');
const { SEED_RAW } = require('./devnet-test-provision.cjs');

// Shared by the read-only preflight and the writer's atomic dispatch fence.
const PROVISION_BLOCKING = `(armed_ms IS NOT NULL OR seen<>0 OR terminal IS NOT NULL)
  AND NOT (coalesce(json_extract(terminal,'$.state'),'')='finalized-failed'
    AND coalesce(json_extract(terminal,'$.provisioned'),1)=0)`;

// Keep the read-only swap check and atomic writer fence on the same predicate.
const TEST_SWAP_BLOCKING = `(prior.armed_ms IS NOT NULL OR prior.seen<>0 OR prior.terminal IS NOT NULL)
  AND NOT (coalesce(json_extract(prior.terminal,'$.state'),'')='finalized-failed'
    AND coalesce(json_extract(prior.terminal,'$.attributedFill'),1)=0)`;

function finalizedTestBuyReceipt(row, signature) {
  const terminal = row?.terminal && JSON.parse(row.terminal);
  const receipt = terminal?.receipt;
  if (row?.action === 'buy' && terminal?.state === 'finalized' &&
      terminal.attributedFill === true && receipt?.status === 'finalized-test-only-buy' &&
      receipt.testOnly === true && receipt.signature === signature && receipt.reviewHash === row.approved_hash &&
      receipt.feePayer === WALLET && receipt.yes?.beforeRaw === '0' && receipt.no?.afterRaw === '0')
    return receipt;
}

const stores = new Map([
  ['provision', ['devnet-provision-intents', 'devnet-provisions.sqlite',
    'SELECT signature, armed_ms, ack_ms FROM provisions WHERE approval=?', 'status']],
  ['swap', ['devnet-test-swap-intents', 'devnet-test-swaps.sqlite',
    'SELECT signature, armed_ms, ack_ms FROM swaps WHERE approved_hash=? AND owner=?', 'swap-status']],
]);

function openExisting(lab, kind) {
  const [folder, filename] = stores.get(kind);
  const local = lstatSync(lab);
  if (!local.isDirectory() || local.uid !== process.getuid() || (local.mode & 0o022))
    throw Error('safe lab directory required');
  const dir = join(lab, folder), meta = lstatSync(dir, { throwIfNoEntry:false });
  if (!meta) return null;
  if (!meta.isDirectory() || meta.uid !== process.getuid() || (meta.mode & 0o077))
    throw Error('private test intent directory required');
  const path = join(dir, filename), file = lstatSync(path, { throwIfNoEntry:false });
  if (!file) return null;
  if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077) || file.nlink !== 1)
    throw Error('private test intent database required');

  return new DatabaseSync(path, { readOnly:true });
}

function isSignature(signature) {
  return typeof signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature) &&
    bs58.decode(signature).length === 64;
}

function originalSignature(row) {
  if (!isSignature(row.signature))
    throw Error('invalid original signature in test intent database');
  return row.signature;
}

function recoverTestIntent(lab, kind, digest) {
  if (!stores.has(kind) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
    throw Error('test intent kind and exact review digest required');
  const [, , query, nextAction] = stores.get(kind);
  const result = { state:'not-recorded', cluster:'devnet', testOnly:true, kind };
  const db = openExisting(lab, kind);
  if (!db) return result;
  try {
    const row = db.prepare(query).get(...(kind === 'swap' ? [digest, WALLET] : [digest]));
    if (!row) return result;
    return { ...result, state:'recorded', signature:originalSignature(row), nextAction,
      attemptArmed:row.armed_ms !== null, acknowledged:row.ack_ms !== null };
  } finally { db.close(); }
}

function readProvisionPreflight(lab) {
  const result = {state:'no-local-blocker',cluster:'devnet',testOnly:true};
  const db = openExisting(lab, 'provision');
  if (!db) return result;
  try {
    const rows = db.prepare(`SELECT signature, json_extract(terminal,'$.state') AS terminal_state,
      json_extract(terminal,'$.provisioned') AS provisioned,
      json_extract(terminal,'$.seedRaw') AS seed_raw
      FROM provisions WHERE ${PROVISION_BLOCKING} ORDER BY signature LIMIT 2`).all();
    if (!rows.length) return result;
    if (rows.length !== 1) throw Error('multiple original provisions require manual review');
    const row = rows[0], signature = originalSignature(row);
    const ready = row.terminal_state === 'finalized' && row.provisioned === 1 && row.seed_raw === String(SEED_RAW);
    return {...result, state:ready ? 'verified-original' : 'check-original', signature};
  } finally { db.close(); }
}

function readTestSwapPreflight(lab, action, original) {
  if (!['buy','sell'].includes(action) || !isSignature(original))
    throw Error('test swap action and original signature required');
  const result = {state:'no-local-blocker',cluster:'devnet',testOnly:true};
  const db = openExisting(lab,'swap');
  try {
    let provision = original;
    if (action === 'sell') {
      const row = db?.prepare('SELECT action, approved_hash, terminal FROM swaps WHERE owner=? AND signature=?')
        .get(WALLET,original);
      const receipt = finalizedTestBuyReceipt(row,original);
      if (!receipt || !isSignature(receipt.provisionSignature))
        return {...result,state:'verified-test-buy-required'};
      provision = receipt.provisionSignature;
    }
    if (!db) return result;
    const rows = db.prepare(`SELECT prior.signature, json_extract(prior.terminal,'$.state') AS terminal_state,
      json_extract(prior.terminal,'$.attributedFill') AS attributed
      FROM swaps AS prior WHERE prior.owner=? AND prior.action=?
      AND json_extract(prior.artifact,'$.terms.provisionSignature')=?
      AND ${TEST_SWAP_BLOCKING} ORDER BY prior.signature LIMIT 2`).all(WALLET,action,provision);
    if (!rows.length) return result;
    if (rows.length !== 1) throw Error('multiple original test swaps require manual review');
    const row = rows[0], signature = originalSignature(row);
    return {...result,state:row.terminal_state === 'finalized' && row.attributed === 1
      ? 'verified-original' : 'check-original', signature};
  } finally { db?.close(); }
}

module.exports = { recoverTestIntent, readProvisionPreflight, PROVISION_BLOCKING,
  readTestSwapPreflight, TEST_SWAP_BLOCKING, finalizedTestBuyReceipt };
