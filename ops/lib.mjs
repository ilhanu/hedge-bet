// Shared setup for Node scripts. Reads CLUSTER (devnet|mainnet) and RPC_URLS (comma separated,
// primary first) from the environment.
import { createRequire } from 'node:module';
import { createPmAmm } from '../app/src/lib/pmamm.ts';
import { createFallbackFetch, createFallbackRpc } from '../app/src/lib/rpc.ts';
import { createPhoenix } from '../app/src/lib/phoenix.ts';
const require = createRequire(import.meta.url);
export const web3 = require('@solana/web3.js');
const sdk = require('@pm-amm/sdk');
const spl = require('@solana/spl-token');

export const CLUSTER = process.env.CLUSTER === 'mainnet' ? 'mainnet' : 'devnet';
export const COLLATERAL_MINT = CLUSTER === 'devnet' ? '3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ' : 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const RPC_URLS = (process.env.RPC_URLS || (CLUSTER === 'devnet' ? 'https://api.devnet.solana.com' : 'https://api.mainnet-beta.solana.com')).split(',').map((s) => s.trim()).filter(Boolean);
export const rpc = createFallbackRpc(RPC_URLS);
export const connection = new web3.Connection(RPC_URLS[0], { commitment: 'confirmed', fetch: createFallbackFetch(RPC_URLS) });
export const pm = createPmAmm({ sdk, web3, spl, connection, collateralMint: COLLATERAL_MINT });
export const phx = createPhoenix({ rpcUrl: process.env.PHOENIX_RPC_URL || 'https://api.mainnet-beta.solana.com' });
