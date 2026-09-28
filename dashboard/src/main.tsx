import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { AdminApp } from './admin/AdminApp';
import './index.css';
import './admin/admin.css';

// /dashboard/admin: the full-width web admin page; everything else is the menubar dashboard.
const admin = /^\/dashboard\/admin(\/|$)/.test(window.location.pathname);
if (admin) document.documentElement.classList.add('asx-admin');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {admin ? <AdminApp /> : <App />}
  </StrictMode>,
);
