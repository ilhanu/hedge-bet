'use strict';

const { paperFill } = require('./hedge.cjs');

const PHOENIX = 'https://perp-api.phoenix.trade';
const DEVNET_RPC = 'https://api.devnet.solana.com';
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const PM_PROGRAM = 'GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y';
const M_USDC = '3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ';
const MARKET_SIZE = 443;

async function readPhoenixPaper({ symbol, side, quantityBase }, fetchFn = fetch) {
  if (typeof symbol !== 'string' || !/^[A-Z0-9._-]{1,16}$/.test(symbol)) throw new Error('Invalid Phoenix symbol');
  async function get(path) {
    const response = await fetchFn(PHOENIX + path, { signal: AbortSignal.timeout(8_000), redirect: 'error' });
    if (!response.ok) throw new Error('Phoenix public read failed (HTTP ' + response.status + ')');
    return response.json();
  }
  const id = encodeURIComponent(symbol);
  const [market, book] = await Promise.all([
    get('/v1/view/exchange/market/' + id), get('/v1/view/orderbook/' + id),
  ]);
  if (market.symbol !== symbol || typeof market.marketPubkey !== 'string' ||
      !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(market.marketPubkey)) throw new Error('Invalid Phoenix market response');
  return paperFill({ market, book, side, quantityBase });
}

async function connectPmDevnet(rpc = DEVNET_RPC) {
  const { PmAmmClient, decodeName, deriveMarketPda } = require('@pm-amm/sdk');
  const { Connection, PublicKey } = require('@solana/web3.js');
  const { BorshAccountsCoder, convertIdlToCamelCase } = require('@anchor-lang/core');
  const { quoteSwap } = require('./vendor/pm-amm-helpers.mts');
  const connection = new Connection(rpc, { commitment: 'confirmed', disableRetryOnRateLimit: true,
    fetch: (url, opts) => fetch(url, { ...opts, signal: AbortSignal.timeout(10_000) }) });
  if (await connection.getGenesisHash() !== DEVNET_GENESIS) throw new Error('pm-AMM RPC must be Solana devnet');
  const programId = new PublicKey(PM_PROGRAM);
  const collateral = new PublicKey(M_USDC);
  const client = PmAmmClient.readOnly(connection, programId, collateral);
  const coder = new BorshAccountsCoder(convertIdlToCamelCase(require('@pm-amm/sdk/idl/pm_amm.json')));
  const valid = (address, m) => deriveMarketPda(programId, BigInt(m.marketId.toString())).equals(address) &&
    m.collateralMint.equals(collateral) && m.group.equals(PublicKey.default);
  async function capture(base58) {
    const address = new PublicKey(base58);
    const requestedAtMs = Date.now();
    const {value: info, context} = await connection.getAccountInfoAndContext(address);
    if (!info || info.executable || !info.owner.equals(programId) || info.data.length !== MARKET_SIZE) return null;
    const m = coder.decode('market', info.data);
    if (!valid(address, m)) return null;
    const observedAtMs = Date.now();
    const meta = { address: base58, authority: m.authority.toBase58(), name: decodeName(m.name),
      startTs: m.startTs.toNumber(), endTs: m.endTs.toNumber(), lastAccrualTs: m.lastAccrualTs.toNumber(),
      observedAtMs, requestMs: observedAtMs - requestedAtMs, slot: context.slot, resolved: m.resolved, winningSide: m.winningSide,
      yesMint: m.yesMint.toBase58(), noMint: m.noMint.toBase58(),
      lZeroBits: m.lZero.toString(), reserveYesBits: m.reserveYes.toString(), reserveNoBits: m.reserveNo.toString() };
    return { meta, endTs: meta.endTs, open: !m.resolved && m.winningSide === 0 && !m.lZero.isZero(),
      quote(direction, amount, now) {
        if (meta.startTs > now || meta.lastAccrualTs > now || meta.endTs <= now || m.lZero.isZero() || m.resolved) return null;
        return quoteSwap(m, direction, amount, now);
      } };
  }
  return {
    capture,
    async discover() { // Lab only; not an approved hedge catalog. Never poll this bulk scan.
      const now = Math.floor(Date.now() / 1000);
      const accounts = await client.fetchAllMarkets(MARKET_SIZE);
      return accounts.filter(({publicKey, account: m}) => valid(publicKey, m) && !m.resolved && m.winningSide === 0 &&
        m.endTs.toNumber() > now + 90 && m.startTs.toNumber() <= now && !m.lZero.isZero())
        .map(({publicKey, account: m}) => ({ address: publicKey.toBase58(), name: decodeName(m.name), endTs: m.endTs.toNumber() }));
    },
    async readReceipt(signature, owner) {
      if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) throw new Error('Invalid transaction signature');
      const wallet = new PublicKey(owner).toBase58();
      const tx = await connection.getParsedTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 1 });
      if (!tx || !tx.meta || tx.meta.err) throw new Error('No successful finalized devnet transaction');
      const steps = [...tx.transaction.message.instructions, ...((tx.meta.innerInstructions ?? []).flatMap(x => x.instructions))];
      if (!steps.some(ix => ix.programId.equals(programId))) throw new Error('No pm-AMM invocation');
      const values = new Map();
      for (const [sign, list] of [[-1n, tx.meta.preTokenBalances], [1n, tx.meta.postTokenBalances]]) {
        for (const b of list ?? []) if (b.owner === wallet) {
          const prev = values.get(b.mint) ?? { raw: 0n, decimals: b.uiTokenAmount.decimals };
          prev.raw += sign * BigInt(b.uiTokenAmount.amount);
          values.set(b.mint, prev);
        }
      }
      const walletTokenDeltas = Object.fromEntries([...values].filter(([,v]) => v.raw !== 0n)
        .map(([mint,v]) => [mint, { amountRaw: v.raw.toString(), decimals: v.decimals }]));
      if (!Object.keys(walletTokenDeltas).length) throw new Error('No attributable wallet token deltas');
      return { cluster: 'devnet', finalized: true, signature, wallet, slot: tx.slot, blockTime: tx.blockTime,
        transactionFeeLamports: tx.meta.fee, walletTokenDeltas };
    },
    async checkProgram() {
      if (!(await connection.getAccountInfo(programId))?.executable) throw new Error('pm-AMM devnet program not executable');
      return { cluster: 'devnet', programId: PM_PROGRAM, collateral: M_USDC };
    },
    async read(candidate) {
      const snap = await capture(candidate.address);
      if (!snap || snap.meta.authority !== candidate.authority || snap.meta.name !== candidate.name ||
          snap.endTs !== candidate.tradeEndTs) return null;
      return snap;
    },
  };
}

module.exports = { readPhoenixPaper, connectPmDevnet, DEVNET_RPC, DEVNET_GENESIS, PM_PROGRAM, M_USDC };
