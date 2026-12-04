'use strict';
// Decision support only. No signing, fallback source, or resolver override.
const SOL_USD = 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';
const RULE = 'sol-usd-crossing-v1';
const stamp = x => Number.isSafeInteger(x) && x >= 0;
const decimal = x => typeof x === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(x);
function settlement({observation, strikeMicro}, row, now) {
  if (!stamp(observation) || !observation || observation % 900 || !decimal(strikeMicro) ||
      strikeMicro === '0' || !stamp(now)) throw new RangeError('invalid terms or clock');
  const hold = reason => ({rule: RULE, state:'unresolved', reason});
  if (now < observation) return hold('before-observation');
  if (row?.id !== SOL_USD) return hold('missing-feed');
  const p = row.price, prev = row.metadata?.prev_publish_time;
  if (!stamp(p?.publish_time) || !stamp(prev) || prev >= observation ||
      p.publish_time < observation || p.publish_time > now || p.publish_time - observation > 5 ||
      observation - prev > 10) return hold('no-timely-crossing');
  if (!decimal(p.price) || !decimal(p.conf) || !Number.isInteger(p.expo) ||
      p.expo < -18 || p.expo > 0) return hold('invalid-price');
  const price = BigInt(p.price);
  if (!price || BigInt(p.conf)*10000n > price*25n) return hold('low-confidence');
  return {rule:RULE,state:'candidate',outcome:price*1000000n < BigInt(strikeMicro)*10n**BigInt(-p.expo) ? 'yes':'no',
    publishTime:p.publish_time};
}
module.exports = {SOL_USD, RULE, settlement};
