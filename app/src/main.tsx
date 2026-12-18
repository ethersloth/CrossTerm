import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/ibm-plex-mono/600.css';
import '@fontsource/ibm-plex-mono/700.css';
import '@fontsource/ibm-plex-mono/700-italic.css';
import '@fontsource/vt323/400.css';
import './theme/theme.css';
import { installThemeCss } from './theme/themes';
installThemeCss();
import { App } from './App';
import { notify } from './store';

window.addEventListener('error', (e) => notify(`UI error: ${e.message}`));
// Monaco cancels superseded work (completions, hovers) by rejecting with a
// "Canceled" error; that is routine, not a failure.
const isCancel = (r: unknown) => (r as Error | undefined)?.name === 'Canceled' || (r as Error | undefined)?.message === 'Canceled';
window.addEventListener('unhandledrejection', (e) => {
  if (isCancel(e.reason)) return;
  notify(`UI error: ${(e.reason as Error | undefined)?.message ?? e.reason}`);
});

document.fonts.ready.finally(() => createRoot(document.getElementById('root')!).render(<App />));
