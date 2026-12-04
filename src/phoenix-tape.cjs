'use strict';

const API = 'https://perp-api.phoenix.trade';

function acceptBook(update, previous, nowMs, ageMs = 5_000) {
  const slot = Number(update.slot);
  const slotIndex = update.slotIndex ?? 0;
  if (!Number.isSafeInteger(slot) || slot <= 0 || !Number.isSafeInteger(slotIndex) ||
      !Number.isFinite(update.ts) || update.ts > nowMs + 2_000 || nowMs - update.ts > ageMs ||
      (previous && (slot < previous.slot || (slot === previous.slot && slotIndex <= previous.slotIndex))) ||
      !Array.isArray(update.bids) || !update.bids.length || !Array.isArray(update.asks) || !update.asks.length) return null;
  return { symbol: update.market, slot, slotIndex, venueTimeMs: update.ts, receivedAtMs: nowMs, bids: update.bids, asks: update.asks };
}

async function* phoenixTape({ symbol = 'SOL', signal, maxAgeMs = 5_000, minIntervalMs = 15_000 } = {}) {
  if (!/^[A-Z0-9._-]{1,16}$/.test(symbol)) throw new Error('Invalid Phoenix symbol');
  const { createPhoenixClient } = await import('@ellipsis-labs/rise');
  const client = createPhoenixClient({
    apiUrl: API, rpcUrl: 'https://api.mainnet-beta.solana.com',
    ws: { connectMode: 'eager' }, exchangeMetadata: { stream: false },
  });
  try {
    const market = await client.api.markets().getMarket(symbol);
    if (market.symbol !== symbol || market.marketStatus !== 'active') throw new Error('Phoenix market unavailable');
    let last;
    for await (const event of client.streams.l2Book(symbol, signal)) {
      if (event.market !== symbol) continue;
      const book = acceptBook(event, last, Date.now(), maxAgeMs);
      if (!book || (last && book.receivedAtMs - last.receivedAtMs < minIntervalMs)) continue;
      last = book;
      yield { source: 'phoenix-rise/ws-l2', market: {
        symbol, marketStatus: market.marketStatus, marketPubkey: market.marketPubkey,
        baseLotsDecimals: market.baseLotsDecimals, takerFee: market.takerFee,
      }, book };
    }
  } finally { client.dispose(); }
}

module.exports = { acceptBook, phoenixTape };
