import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './index.css';

// /dashboard/admin: the full-width web admin page; everything else is the menubar dashboard.
const admin = /^\/dashboard\/admin(\/|$)/.test(window.location.pathname);
const AdminApp = lazy(async () => {
  const module = await import('./admin/AdminApp');
  return { default: module.AdminApp };
});
if (admin) document.documentElement.classList.add('asx-admin');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {admin ? <Suspense fallback="Loading…"><AdminApp /></Suspense> : <App />}
  </StrictMode>,
);
