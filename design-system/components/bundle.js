/* @ds-bundle: {"format":4,"namespace":"HedgeBet","components":[{"name":"Button"},{"name":"Icon"},{"name":"Badge"},{"name":"Amount"},{"name":"ModeBanner"},{"name":"Notice"},{"name":"WalletChip"},{"name":"MarketCard"},{"name":"TimeLadder"},{"name":"EmptyState"},{"name":"SideToggle"},{"name":"AmountField"},{"name":"LegBreakdown"},{"name":"ScenarioGrid"},{"name":"IntentTracker"},{"name":"PositionCard"},{"name":"ActivityRow"}]} */
(function () {
  var React = window.React;
  var h = React.createElement;
  var F = React.Fragment;
  function cx() { return Array.prototype.filter.call(arguments, Boolean).join(' '); }
  var uid = 0;
  function useId(prefix) { var r = React.useRef(null); if (r.current === null) { uid += 1; r.current = prefix + uid; } return r.current; }

  /* ---------- Icon ---------- */
  var PATHS = {
    'arrow-up': 'M12 19V5M5 12l7-7 7 7',
    'arrow-down': 'M12 5v14M19 12l-7 7-7-7',
    check: 'M5 12.5l4.5 4.5L19 7.5',
    x: 'M6 6l12 12M18 6L6 18',
    clock: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
    alert: 'M12 9v4M12 16.5v.5M10.3 3.9L2.4 17.6A2 2 0 0 0 4.1 20.6h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
    info: 'M12 11v6M12 7.5v.5M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
    question: 'M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17v.5M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
    shield: 'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z',
    external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
    wallet: 'M4 7h15a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM4 7V6a1 1 0 0 1 1-1h11M16 13h.5',
    refresh: 'M20 11a8 8 0 0 0-14.5-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.5 4.5L20 16M20 20v-4h-4',
    die: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM8.5 8.5h0M15.5 15.5h0M12 12h0'
  };
  function Icon(p) {
    var size = p.size || 16;
    return h('svg', { className: cx('hb-icon', p.className), width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: p.name === 'die' ? 2.25 : 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': p.label ? undefined : true, role: p.label ? 'img' : undefined, 'aria-label': p.label },
      h('path', { d: PATHS[p.name] || PATHS.info }));
  }

  /* ---------- Button ---------- */
  function Button(p) {
    var reasonId = useId('hb-reason-');
    var variant = p.variant || 'secondary';
    var rest = Object.assign({}, p);
    ['variant', 'size', 'block', 'disabledReason', 'icon', 'children', 'className'].forEach(function (k) { delete rest[k]; });
    var disabled = !!(p.disabled || p.disabledReason);
    var btn = h('button', Object.assign({ type: 'button' }, rest, {
      disabled: disabled,
      'aria-describedby': p.disabledReason ? reasonId : rest['aria-describedby'],
      className: cx('hb-btn', 'hb-btn-' + variant, p.size === 'sm' && 'hb-btn-sm', p.block && 'hb-btn-block', p.className)
    }), p.icon ? h(Icon, { name: p.icon }) : null, p.children);
    if (!p.disabledReason) return btn;
    return h('span', { className: cx('hb-btn-wrap', p.block && 'hb-btn-block') }, btn, h('span', { id: reasonId, className: 'hb-btn-reason' }, p.disabledReason));
  }

  /* ---------- Badge ---------- */
  var TONE_ICON = { warn: 'clock', danger: 'alert', hedge: 'check', long: 'arrow-up', short: 'arrow-down' };
  function Badge(p) {
    var tone = p.tone || 'neutral';
    var icon = p.icon === false ? null : (p.icon || TONE_ICON[tone]);
    return h('span', { className: cx('hb-badge', 'hb-badge-' + tone, p.className) }, icon ? h(Icon, { name: icon, size: 12 }) : null, p.children);
  }

  /* ---------- Amount ---------- */
  function fmt(v, decimals) {
    if (v === null || v === undefined || v === '') return '—';
    if (typeof v === 'string') return v;
    var d = decimals === undefined ? 2 : decimals;
    var s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
    return (v < 0 ? '−' : '') + s;
  }
  function Amount(p) {
    var kind = p.kind || 'observed';
    var prefix = p.prefix || (kind === 'projected' ? '≈ ' : kind === 'minimum' ? '≥ ' : kind === 'maximum' ? '≤ ' : '');
    var sign = p.signed && typeof p.value === 'number' && p.value > 0 ? '+' : '';
    var cls = kind === 'paper' ? 'hb-amt-paper' : (kind === 'projected' || kind === 'minimum' || kind === 'maximum') ? 'hb-amt-projected' : '';
    var title = kind === 'projected' ? 'Projected from the quote, not observed' : kind === 'paper' ? 'Simulated paper value, not on-chain' : kind === 'observed' ? 'Observed in finalized evidence' : undefined;
    return h('span', { className: cx('hb-amt', cls, p.className), title: title },
      prefix, h('span', { className: 'hb-amt-v' }, sign + fmt(p.value, p.decimals)),
      p.unit ? h('span', { className: 'hb-amt-unit' }, p.unit) : null,
      kind === 'paper' && p.tag !== false ? h('span', { className: 'hb-amt-tag' }, 'paper') : null);
  }

  /* ---------- ModeBanner ---------- */
  function ModeBanner(p) {
    var mode = p.mode || 'mixed';
    if (mode === 'fixture') {
      return h('div', { className: 'hb-mode hb-mode-one', role: 'note' }, h('div', { className: 'hb-mode-half hb-mode-fixture' },
        h('span', { className: 'hb-eyebrow' }, 'Local fixture'),
        h('strong', null, 'Deterministic test data'),
        h('span', { className: 'hb-caption' }, 'Nothing is signed or sent. Use for UX checks only.')));
    }
    if (mode === 'paired') {
      return h('div', { className: 'hb-mode hb-mode-one', role: 'note' }, h('div', { className: 'hb-mode-half hb-mode-off' },
        h('span', { className: 'hb-eyebrow' }, 'Live paired mode'),
        h('strong', null, 'Off until verified'),
        h('span', { className: 'hb-caption' }, 'Opens only when both legs fill in one wallet-approved transaction on one cluster, or neither does.')));
    }
    return h('div', { className: 'hb-mode', role: 'note', 'aria-label': 'Paper perp plus devnet hedge' },
      h('div', { className: 'hb-mode-half hb-mode-paper' },
        h('span', { className: 'hb-eyebrow' }, 'Perp leg · Phoenix'),
        h('strong', null, 'Paper'),
        h('span', { className: 'hb-caption' }, p.perpNote || 'Live mainnet book, simulated fill. No order is placed.')),
      h('div', { className: 'hb-mode-half hb-mode-devnet' },
        h('span', { className: 'hb-eyebrow' }, 'Hedge leg · pm-AMM'),
        h('strong', null, 'Solana devnet'),
        h('span', { className: 'hb-caption' }, p.hedgeNote || 'Wallet-signed with devnet mUSDC. Results reported separately.')));
  }

  /* ---------- Notice ---------- */
  var NOTICE_ICON = { info: 'info', warn: 'clock', danger: 'alert', hedge: 'check' };
  function Notice(p) {
    var tone = p.tone || 'info';
    return h('div', { className: cx('hb-notice', 'hb-notice-' + tone, p.className), role: tone === 'danger' ? 'alert' : 'status' },
      h(Icon, { name: p.icon || NOTICE_ICON[tone] }),
      h('div', { className: 'hb-notice-title' }, p.title),
      p.children ? h('div', { className: 'hb-notice-body' }, p.children) : null,
      p.action ? h('div', { className: 'hb-notice-action' }, h(Button, { size: 'sm', variant: p.action.variant || 'secondary', onClick: p.action.onClick, icon: p.action.icon }, p.action.label)) : null);
  }

  /* ---------- WalletChip ---------- */
  function shortAddr(a) { return a && a.length > 10 ? a.slice(0, 4) + '…' + a.slice(-4) : (a || ''); }
  function WalletChip(p) {
    if (!p.address) return h(Button, { size: 'sm', icon: 'wallet', onClick: p.onConnect }, 'Connect wallet');
    var state = p.mismatch ? 'mismatch' : (p.session || 'signed-in');
    var cls = state === 'signed-in' ? 'hb-wallet-on' : state === 'expired' ? 'hb-wallet-expired' : state === 'mismatch' ? 'hb-wallet-mismatch' : '';
    var word = state === 'signed-in' ? 'Signed in' : state === 'expired' ? 'Session expired' : state === 'mismatch' ? 'Wrong cluster' : 'Not signed in';
    return h('span', { className: cx('hb-wallet', cls), title: p.address },
      h('span', { className: 'hb-wallet-dot', 'aria-hidden': true }),
      h('span', { className: 'hb-num' }, shortAddr(p.address)),
      h(Badge, { tone: p.cluster === 'devnet' ? 'devnet' : p.cluster === 'mainnet' ? 'danger' : 'neutral', icon: false }, p.cluster || 'devnet'),
      h('span', { className: 'hb-caption' }, word));
  }

  /* ---------- TimeLadder ---------- */
  function utc(t) { var d = new Date(t); return d.toISOString().slice(11, 19); }
  function rel(ms) {
    var past = ms < 0; ms = Math.abs(ms);
    var s = Math.round(ms / 1000), m = Math.floor(s / 60); s = s % 60;
    var txt = (m ? m + 'm ' : '') + s + 's';
    return past ? txt + ' ago' : 'in ' + txt;
  }
  function TimeLadder(p) {
    var ev = p.events || [];
    var now = p.now;
    var start = Math.min(now, ev.length ? ev[0].at : now) - 30000;
    var end = Math.max.apply(null, ev.map(function (e) { return e.at; }).concat([now])) + 30000;
    var pct = function (t) { return ((t - start) / (end - start) * 100).toFixed(2) + '%'; };
    var cutoff = ev.filter(function (e) { return e.key === 'cutoff'; })[0];
    return h('div', { className: 'hb-ladder' },
      h('div', { className: 'hb-ladder-track', role: 'img', 'aria-label': 'Timeline: ' + ev.map(function (e) { return e.label + ' ' + utc(e.at) + ' UTC'; }).join(', ') },
        cutoff ? h('div', { className: 'hb-ladder-open', style: { width: pct(cutoff.at) } }) : null,
        ev.map(function (e) { return h('span', { key: e.key, className: cx('hb-ladder-tick', 'is-' + e.key), style: { left: pct(e.at) } }); }),
        h('span', { className: 'hb-ladder-now', style: { left: pct(now) } }, 'Now ' + utc(now))),
      h('div', { className: 'hb-ladder-legend' }, ev.map(function (e) {
        var past = e.at <= now;
        return h('div', { key: e.key },
          h('span', { className: 'hb-eyebrow' }, e.label),
          h('span', { className: cx('hb-num', past && 'is-past') }, utc(e.at) + ' UTC'),
          h('span', { className: 'hb-caption' }, rel(e.at - now)));
      })));
  }

  /* ---------- MarketCard ---------- */
  function MarketCard(p) {
    var m = p.market || {};
    var eligible = m.eligible !== false;
    return h('article', { className: cx('hb-card', p.selected && 'hb-card-selected', !eligible && 'hb-card-ineligible'), 'aria-current': p.selected ? 'true' : undefined },
      h('div', { className: 'hb-card-head' },
        h('div', { className: 'hb-col', style: { gap: 4 } },
          h('span', { className: 'hb-eyebrow' }, (m.asset || 'SOL/USD') + ' · ' + (m.window || '15-minute')),
          h('h3', { className: 'hb-card-title' }, m.title)),
        eligible ? h(Badge, { tone: 'hedge' }, 'Reviewed') : h(Badge, { tone: 'warn', icon: 'alert' }, 'Not eligible')),
      h('dl', { className: 'hb-dl' },
        h('dt', null, 'Pays YES if'), h('dd', null, m.rule),
        h('dt', null, 'Price source'), h('dd', null, m.source),
        h('dt', null, 'Observation'), h('dd', { className: 'hb-num' }, m.observation),
        h('dt', null, 'Trading cutoff'), h('dd', { className: 'hb-num' }, m.cutoff),
        h('dt', null, 'Depth for size'), h('dd', null, m.depthOk ? h(Badge, { tone: 'hedge' }, 'Fills ' + (m.depthFor || 'requested size')) : h(Badge, { tone: 'warn', icon: 'alert' }, 'Too thin for ' + (m.depthFor || 'this size')))),
      !eligible && m.reason ? h(Notice, { tone: 'warn', title: 'Why this market is not offered' }, m.reason) : null,
      h('div', { className: 'hb-pos-foot' },
        h('span', { className: 'hb-caption' }, 'Terms ' + (m.termsVersion || 'v1') + ' · Resolver ' + (m.resolver || 'manual')),
        p.onSelect ? h(Button, { size: 'sm', variant: p.selected ? 'primary' : 'secondary', disabledReason: eligible ? undefined : 'Pick a reviewed market.', onClick: p.onSelect, icon: p.selected ? 'check' : undefined }, p.selected ? 'Selected' : 'Hedge with this') : null));
  }

  /* ---------- EmptyState ---------- */
  function EmptyState(p) {
    return h('div', { className: 'hb-empty' },
      h('div', { className: 'hb-empty-mark', 'aria-hidden': true },
        h('i', { style: { left: 7, top: 7 } }), h('i', { style: { left: 16, top: 16 } }), h('i', { style: { left: 25, top: 25 } })),
      h('h3', null, p.title),
      p.children ? h('p', null, p.children) : null,
      p.action ? h(Button, { variant: p.action.variant || 'secondary', onClick: p.action.onClick, icon: p.action.icon }, p.action.label) : null);
  }

  /* ---------- SideToggle ---------- */
  function SideToggle(p) {
    var v = p.value || 'long';
    var opt = function (side, label, icon) {
      return h('button', { type: 'button', role: 'radio', 'aria-checked': v === side ? 'true' : 'false', className: 'is-' + side, onClick: function () { p.onChange && p.onChange(side); } }, h(Icon, { name: icon }), label);
    };
    return h('div', { className: 'hb-seg', role: 'radiogroup', 'aria-label': p.label || 'Direction' }, opt('long', 'Long', 'arrow-up'), opt('short', 'Short', 'arrow-down'));
  }

  /* ---------- AmountField ---------- */
  function AmountField(p) {
    var id = useId('hb-f-');
    var hintId = id + '-h';
    return h('div', { className: cx('hb-field', p.error && 'hb-field-error') },
      h('label', { htmlFor: id }, p.label),
      h('div', { className: 'hb-field-box' },
        h('input', { id: id, inputMode: 'decimal', value: p.value, placeholder: p.placeholder || '0.00', onChange: p.onChange, 'aria-invalid': p.error ? 'true' : undefined, 'aria-describedby': (p.error || p.hint) ? hintId : undefined, readOnly: !p.onChange }),
        p.unit ? h('span', { className: 'hb-field-unit' }, p.unit) : null),
      (p.error || p.hint) ? h('span', { id: hintId, className: 'hb-field-hint' }, p.error || p.hint) : null);
  }

  /* ---------- LegBreakdown ---------- */
  function LegBreakdown(p) {
    return h('div', { className: 'hb-legs' },
      (p.legs || []).map(function (leg, i) {
        return h('section', { key: i, className: cx('hb-leg', 'hb-leg-' + leg.kind), 'aria-label': leg.title },
          h('header', { className: 'hb-leg-head' },
            h('div', { className: 'hb-col', style: { gap: 0 } }, h('span', { className: 'hb-eyebrow' }, leg.kind === 'perp' ? 'Perp leg' : 'Hedge leg'), h('strong', null, leg.title)),
            h(Badge, { tone: leg.mode, icon: false }, leg.mode === 'paper' ? 'Paper · simulated' : leg.mode === 'devnet' ? 'Devnet · on-chain' : 'Local fixture')),
          (leg.rows || []).map(function (r, j) {
            return h('div', { key: j, className: 'hb-leg-row' },
              h('span', null, r.label),
              h(Amount, { value: r.value, unit: r.unit, kind: r.kind || (leg.mode === 'paper' ? 'paper' : 'projected'), decimals: r.decimals, tag: false }),
              r.note ? h('span', { className: 'hb-leg-note' }, r.note) : null);
          }));
      }),
      p.totals && p.totals.length ? h('div', { className: 'hb-totals' },
        h('span', { className: 'hb-eyebrow' }, 'Needed in your wallet, per token'),
        p.totals.map(function (t, k) { return h('div', { key: k }, h('span', null, t.label), h(Amount, { value: t.value, unit: t.unit, kind: t.kind || 'maximum', decimals: t.decimals })); }),
        h('span', { className: 'hb-caption' }, 'Each token is listed on its own. Paper USD is never added to mUSDC or SOL.')) : null);
  }

  /* ---------- ScenarioGrid ---------- */
  function ScenarioGrid(p) {
    return h('div', null,
      h('table', { className: 'hb-table' },
        h('thead', null, h('tr', null,
          h('th', { scope: 'col' }, 'If…'),
          h('th', { scope: 'col', className: 'hb-r' }, p.perpHead || 'Perp · paper USD'),
          h('th', { scope: 'col', className: 'hb-r' }, p.hedgeHead || 'Hedge · mUSDC'))),
        h('tbody', null, (p.scenarios || []).map(function (s, i) {
          return h('tr', { key: i, className: s.tone === 'danger' ? 'hb-scn-danger' : undefined },
            h('td', null, h('div', { className: 'hb-scn-title' }, s.tone === 'danger' ? h(Icon, { name: 'alert' }) : null, s.title), s.note ? h('div', { className: 'hb-scn-note' }, s.note) : null),
            h('td', { className: 'hb-r' }, h(Amount, { value: s.perp, unit: 'USD', kind: 'paper', signed: true, tag: false })),
            h('td', { className: 'hb-r' }, h(Amount, { value: s.hedge, unit: 'mUSDC', kind: 'projected', signed: true })));
        }))),
      h('p', { className: 'hb-caption', style: { margin: '8px 0 0' } }, p.footnote || 'Columns are not added together: paper USD is simulated, mUSDC is devnet collateral. A binary payout does not prevent liquidation.'));
  }

  /* ---------- IntentTracker ---------- */
  var STEPS = [
    { key: 'awaiting-wallet', label: 'Awaiting wallet' },
    { key: 'submitted', label: 'Signed and submitted' },
    { key: 'confirmed', label: 'Confirmed' },
    { key: 'verified', label: 'Finalized and verified' }
  ];
  var ORDER = { 'awaiting-wallet': 0, submitted: 1, confirmed: 2, 'finalized-verifying': 3, verified: 4 };
  var TERMINAL = {
    rejected: { at: 0, tone: 'info', title: 'You rejected this in your wallet', body: 'Nothing was sent. The quote is unchanged until it expires.', action: 'Review again' },
    expired: { at: 0, tone: 'warn', title: 'Quote expired before sending', body: 'Nothing was sent. Prices and expiry may have moved.', action: 'Get a new quote', icon: 'refresh' },
    failed: { at: 2, tone: 'danger', title: 'Transaction failed on-chain', body: 'Neither leg filled. Fees for the attempt may still apply.', action: 'Get a new quote', icon: 'refresh' },
    unknown: { at: 1, tone: 'warn', title: 'Submission unknown', body: 'We lost the response after sending. This is not a failure. Do not start a new trade: check the original intent first.', action: 'Check status', icon: 'refresh' }
  };
  function IntentTracker(p) {
    var st = p.state || 'awaiting-wallet';
    var term = TERMINAL[st];
    var pos = term ? term.at : ORDER[st];
    var times = p.times || {};
    var headline = term ? null : st === 'finalized-verifying' ? 'Finalized, verifying fill' : st === 'verified' ? 'Filled and verified' : STEPS[pos].label;
    return h('div', { className: 'hb-col' },
      h('div', { className: 'hb-row', style: { justifyContent: 'space-between' } },
        h('div', { className: 'hb-col', style: { gap: 2 } }, h('span', { className: 'hb-eyebrow' }, p.title || 'Open hedged position'), headline ? h('strong', null, headline) : null),
        p.intentId ? h('span', { className: 'hb-caption hb-num' }, 'Intent ' + p.intentId) : null),
      h('ol', { className: 'hb-steps' }, STEPS.map(function (s, i) {
        var done = !term && (i < pos || (st === 'verified' && i === 3));
        var current = !term && i === pos && st !== 'verified';
        var stopped = term && i === pos;
        return h('li', { key: s.key, className: cx('hb-step', done && 'is-done', current && 'is-current', stopped && (st === 'unknown' ? 'is-current' : 'is-stopped')), 'aria-current': current ? 'step' : undefined },
          h('span', { className: 'hb-step-bar' }),
          h('span', { className: 'hb-step-label' }, done ? h(Icon, { name: 'check', size: 14 }) : current ? h(Icon, { name: 'clock', size: 14 }) : stopped ? h(Icon, { name: st === 'unknown' ? 'question' : 'x', size: 14 }) : null, i === 3 && st === 'finalized-verifying' ? 'Finalized, verifying fill' : s.label),
          times[s.key] ? h('span', { className: 'hb-step-time' }, times[s.key]) : null);
      })),
      p.signature ? h('span', { className: 'hb-sig' }, 'Signature ', h('a', { href: p.explorerUrl || '#', target: '_blank', rel: 'noreferrer' }, shortAddr(p.signature)), h(Badge, { tone: p.cluster === 'devnet' ? 'devnet' : 'neutral', icon: false }, p.cluster || 'devnet'), h(Icon, { name: 'external', size: 12 })) : null,
      term ? h(Notice, { tone: term.tone, title: term.title, action: { label: term.action, icon: term.icon, onClick: p.onAction } }, term.body) : null);
  }

  /* ---------- PositionCard ---------- */
  var POS_STATUS = {
    open: ['hedge', 'Open · hedged'],
    closing: ['warn', 'Closing'],
    'hedge-only': ['warn', 'Hedge only'],
    'perp-only': ['danger', 'Perp unhedged'],
    'awaiting-resolution': ['warn', 'Awaiting resolution'],
    claimable: ['hedge', 'Claimable'],
    'no-payout': ['neutral', 'No payout'],
    claimed: ['neutral', 'Claimed'],
    closed: ['neutral', 'Closed']
  };
  function PositionCard(p) {
    var x = p.position || {};
    var s = POS_STATUS[x.status] || POS_STATUS.open;
    var perp = x.perp || {}, hedge = x.hedge || {};
    var perpOpen = perp.lots > 0, hedgeOpen = hedge.tokens > 0;
    return h('article', { className: 'hb-card' },
      h('div', { className: 'hb-card-head' },
        h('div', { className: 'hb-col', style: { gap: 4 } },
          h('div', { className: 'hb-row', style: { gap: 8 } }, h(Badge, { tone: x.side === 'short' ? 'short' : 'long' }, x.side === 'short' ? 'Short' : 'Long'), h('span', { className: 'hb-eyebrow' }, 'SOL-PERP')),
          h('h3', { className: 'hb-card-title' }, x.market)),
        h(Badge, { tone: s[0], icon: s[0] === 'neutral' ? false : undefined }, s[1])),
      h('div', { className: 'hb-pos-legs' },
        h('div', { className: cx('hb-pos-leg', !perpOpen && 'is-closed') },
          h('span', { className: 'hb-eyebrow' }, x.perpLabel || 'Perp · paper'),
          h('span', { className: 'hb-num' }, perpOpen ? perp.lots + ' lots · ' + perp.size : 'No perp exposure'),
          perpOpen ? h('span', null, 'Unrealized ', h(Amount, { value: perp.pnl, unit: 'USD', kind: 'paper', signed: true, tag: false })) : null),
        h('div', { className: cx('hb-pos-leg', !hedgeOpen && 'is-closed') },
          h('span', { className: 'hb-eyebrow' }, x.hedgeLabel || 'Hedge · devnet'),
          h('span', { className: 'hb-num' }, hedgeOpen ? hedge.tokens + ' ' + hedge.outcome : 'No outcome tokens'),
          hedgeOpen ? h('span', null, 'Pays if event ', h(Amount, { value: hedge.payout, unit: 'mUSDC', kind: 'projected' })) : null)),
      x.warning ? h(Notice, { tone: x.warningTone || 'warn', title: x.warning.title }, x.warning.body) : null,
      h('div', { className: 'hb-pos-foot' },
        h('span', { className: 'hb-caption' }, 'Evidence ' + (x.evidenceAt || '—')),
        h('div', { className: 'hb-row', style: { gap: 8 } }, (x.actions || []).map(function (a, i) { return h(Button, { key: i, size: 'sm', variant: a.variant, disabledReason: a.disabledReason, onClick: a.onClick }, a.label); }))));
  }

  /* ---------- ActivityRow ---------- */
  function ActivityRow(p) {
    return h('div', { className: 'hb-act' },
      h('span', { className: 'hb-act-time' }, p.time),
      h('div', { className: 'hb-act-main' },
        h('strong', null, p.action),
        h('div', { className: 'hb-act-legs' }, (p.legs || []).map(function (l, i) {
          return h('span', { key: i }, h(Badge, { tone: l.mode, icon: false }, l.mode), ' ', h(Amount, { value: l.value, unit: l.unit, kind: l.kind || (l.mode === 'paper' ? 'paper' : 'observed'), signed: true, decimals: l.decimals, tag: false }));
        })),
        p.signature ? h('span', { className: 'hb-sig' }, h('a', { href: p.explorerUrl || '#', target: '_blank', rel: 'noreferrer' }, shortAddr(p.signature)), ' · ', p.cluster || 'devnet', p.fee ? ' · fee ' + p.fee : '') : null,
        p.guidance ? h('span', { className: 'hb-caption' }, p.guidance) : null),
      h(Badge, { tone: p.tone || 'neutral', icon: p.tone ? undefined : false }, p.status));
  }

  var api = { Button: Button, Icon: Icon, Badge: Badge, Amount: Amount, ModeBanner: ModeBanner, Notice: Notice, WalletChip: WalletChip, MarketCard: MarketCard, TimeLadder: TimeLadder, EmptyState: EmptyState, SideToggle: SideToggle, AmountField: AmountField, LegBreakdown: LegBreakdown, ScenarioGrid: ScenarioGrid, IntentTracker: IntentTracker, PositionCard: PositionCard, ActivityRow: ActivityRow };
  window.HedgeBet = Object.assign(window.HedgeBet || {}, api);
})();
