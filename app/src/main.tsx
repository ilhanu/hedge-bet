import { Buffer } from 'buffer';
(globalThis as any).Buffer ??= Buffer;
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import '@fontsource-variable/bricolage-grotesque';
import 'virtual:hb-tokens.css';
import './ds';
import './app.css';
import { createRoot } from 'react-dom/client';
import { App } from './App';

const saved = localStorage.getItem('hb.theme');
if (saved === 'day' || saved === 'night') document.documentElement.dataset.theme = saved;
createRoot(document.getElementById('root')!).render(<App />);
