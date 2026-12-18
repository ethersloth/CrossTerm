import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/ibm-plex-mono/600.css';
import '@fontsource/ibm-plex-mono/700.css';
import '@fontsource/ibm-plex-mono/700-italic.css';
import '@fontsource/vt323/400.css';
import './theme/theme.css';
import { App } from './App';

document.fonts.ready.finally(() => createRoot(document.getElementById('root')!).render(<App />));
