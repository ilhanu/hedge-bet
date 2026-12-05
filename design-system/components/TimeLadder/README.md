# TimeLadder

TimeLadder puts the four times of a trade on one track: quote expiry, last entry, trading cutoff and observation. It shows that a quarter-hour market is not 15 minutes of cover from the moment of the click.

## Props
- `now`: epoch ms. The consumer re-renders it, for example every second, from server-corrected time.
- `events`: an array of `{ key, label, at }`. The keys `quote`, `entry`, `cutoff` and `observation` get their own tick colors: the cutoff in warn and the observation in hedge.

## Rules
- Show all times in UTC with seconds, and give the relative time underneath.
- The green fill ends at the trading cutoff. After the cutoff, the hedge can't be sold, but the position view stays available.
- Use the backend's time, not the browser's, for anything that enables a button.
