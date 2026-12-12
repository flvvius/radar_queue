import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

// Apple devices use SF Pro (system font). Inter is the bundled fallback elsewhere;
// all subsets, so Romanian diacritics work offline once cached. Plex Mono is for codes only.
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/ibm-plex-mono/500.css';
// Beach, Please! brand layer: Anton (display, closest OFL match to their "gravity") + Geist (body).
import '@fontsource/anton/400.css';
import '@fontsource/geist-sans/400.css';
import '@fontsource/geist-sans/600.css';
import '@fontsource/geist-sans/800.css';

import './styles/tokens.css';
import './styles/brand-beach-please.css';
import { App } from './App';

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
