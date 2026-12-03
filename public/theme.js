// theme.js — modo claro/oscuro. La parte que evita el "flash" de tema
// equivocado va inline en el <head> de cada página (se ejecuta antes de
// pintar nada); acá solo queda la lógica del botón, para que no haga falta
// repetirla en cada archivo.
'use strict';

function isDarkActive() {
  const t = document.documentElement.getAttribute('data-theme');
  if (t === 'dark') return true;
  if (t === 'light') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function toggleTheme() {
  const next = isDarkActive() ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try {
    localStorage.setItem('bitacora-theme', next);
  } catch (e) {
    // si el navegador bloquea localStorage (modo privado, etc.) el toggle
    // igual funciona, solo que no se acuerda la próxima vez
  }
  updateThemeToggleButton();
}

function updateThemeToggleButton() {
  const btn = document.getElementById('btn-theme-toggle');
  if (!btn || typeof icon !== 'function') return;
  const dark = isDarkActive();
  btn.innerHTML = icon(dark ? 'sun' : 'moon', 16);
  btn.title = dark ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro';
}

function initThemeToggleButton() {
  const btn = document.getElementById('btn-theme-toggle');
  if (!btn) return;
  btn.addEventListener('click', toggleTheme);
  updateThemeToggleButton();
}
