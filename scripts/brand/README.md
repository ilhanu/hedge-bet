# Brand imagery

The committed files under `assets/brand/` are the release. These scripts regenerate the raster images.

- `hedge-topiary.js` is the procedural boxwood renderer, used in the browser canvas: `Hedge.die` draws the isometric topiary die and `Hedge.topiary` draws the heart, spade, diamond and club. It is seeded, so a render repeats exactly.
- `render-imagery.cjs` renders the topiary illustrations, banners and `icon-1024` with Playwright. It writes PNGs: the banners and social images are released as 88% JPEG, and the icons are scaled down from `icon-1024.png` with Lanczos resampling.
- `wordmark-path.json` holds the "Hedge Bet" outlines, taken from Bricolage Grotesque Bold 96pt (SIL Open Font License) with −30 tracking.

The vector marks (`logo/*.svg`, `icons/favicon.svg`) are committed outputs. Edit them directly. The usage rules are in the Hedge Bet design system's brand book.
