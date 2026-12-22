import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
// 書体はアプリに同梱する（OS に無くても同じ見た目にする。外からは取りに行かない）
import '@fontsource-variable/noto-sans-jp';
import './styles.css';

const el = document.getElementById('root');
if (el) {
  createRoot(el).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
