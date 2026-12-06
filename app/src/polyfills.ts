// Must be the first import in main.tsx: ESM imports are hoisted, so assigning globals inline
// in main.tsx would run after web3.js/Anchor have already evaluated.
import { Buffer } from 'buffer';
(globalThis as any).Buffer ??= Buffer;
