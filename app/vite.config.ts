import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { createRpcProxy, scanMarkets, upstreamHealth, upstreamsFromEnv } from './src/lib/rpcproxy.ts';
import { createDrip, handleDrip, parseKey } from './src/lib/drip.ts';

const ds = fileURLToPath(new URL('../design-system/', import.meta.url));

// Generates CSS custom properties from design-system/tokens.json (Night default, Day via data-theme
// or the OS preference) and strips the remote font import from the component CSS: fonts are self-hosted.
function designTokens(): Plugin {
  const id = 'virtual:hb-tokens.css', resolved = '\0' + id + '?.css';
  return {
    name: 'hb-design-tokens',
    resolveId: (source) => (source === id ? resolved : null),
    load(source) {
      if (source !== resolved) return null;
      const t = JSON.parse(readFileSync(ds + 'tokens.json', 'utf8'));
      const self = { sans: 'Geist Variable', mono: 'Geist Mono Variable', display: 'Bricolage Grotesque Variable' } as Record<string, string>;
      const shared = [
        ...Object.entries(t.type.families as Record<string, string>).map(([k, v]) => `--font-${k}: "${self[k]}", ${v};`),
        ...t.spacing.tokens.map((x: any) => `--${x.name}: ${x.value};`),
        ...t.radius.tokens.map((x: any) => `--${x.name}: ${x.value};`),
      ].join('\n  ');
      const theme = (name: string) => [...t.color.tokens, ...t.shadow.tokens].map((x: any) => `--${x.name}: ${x.value[name]};`).join('\n  ');
      return `:root {\n  ${shared}\n  color-scheme: dark;\n  ${theme('night')}\n}\n` +
        `:root[data-theme="day"] {\n  color-scheme: light;\n  ${theme('day')}\n}\n` +
        `@media (prefers-color-scheme: light) {\n  :root:not([data-theme]) {\n  color-scheme: light;\n  ${theme('day')}\n  }\n}\n`;
    },
  };
}
function localFonts(): Plugin {
  return {
    name: 'hb-local-fonts',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('design-system/components/bundle.css')) return null;
      return code.replace(/@import url\("https:\/\/fonts\.googleapis\.com[^"]*"\);?\n?/, '');
    },
  };
}

/** Dev server: same /api/rpc proxy as production, keys from the shell env (never bundled). */
function rpcProxyDev() {
  return {
    name: 'hb-rpc-proxy-dev',
    configureServer(server: any) {
      const ups = upstreamsFromEnv(process.env as Record<string, string | undefined>);
      if (!ups.length) return;
      const proxy = createRpcProxy({ upstreams: ups });
      const env = process.env as Record<string, string | undefined>;
      const drip = env.HB_DRIP_KEY ? createDrip({ rpcUrls: ups, key: parseKey(env.HB_DRIP_KEY) }) : null;
      server.middlewares.use('/api/scan', async (req: any, res: any) => {
        const q = new URL(req.url, 'http://x').searchParams;
        const { status, body } = await scanMarkets(ups, q.get('prefix') ?? '', q.get('mint') ?? '');
        res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body));
      });
      server.middlewares.use('/api/drip', (req: any, res: any) => {
        let body = '';
        req.on('data', (c: any) => { body += c; });
        req.on('end', async () => {
          const { status, body: out } = await handleDrip(drip, req.method, body, req.socket.remoteAddress ?? 'dev');
          res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(out));
        });
      });
      server.middlewares.use('/api/rpc', async (req: any, res: any) => {
        if (req.method === 'GET' && String(req.url).includes('health')) {
          const u = await upstreamHealth(ups);
          res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: u.some((x) => x.ok), upstreams: u })); return;
        }
        let body = '';
        req.on('data', (c: any) => { body += c; });
        req.on('end', async () => {
          const { status, text } = await proxy(req.method, body, req.socket.remoteAddress ?? 'dev');
          res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(text);
        });
      });
    },
  };
}

const build = (process.env.VERCEL_GIT_COMMIT_SHA || (() => { try { return execSync('git rev-parse HEAD').toString(); } catch { return 'dev'; } })()).trim().slice(0, 7);

export default defineConfig({
  plugins: [designTokens(), localFonts(), rpcProxyDev(), react()],
  // pm-AMM SDK (Anchor/web3.js) expects a couple of Node globals.
  define: { 'process.env': {}, global: 'globalThis', 'import.meta.env.VITE_BUILD': JSON.stringify(build) },
  server: { fs: { allow: ['..'] } },
  build: { target: 'es2022', sourcemap: false, assetsInlineLimit: 0 },
});
