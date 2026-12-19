/**
 * DOM helpers yang aman: SEMUA teks masuk lewat textContent / createTextNode,
 * tidak ada innerHTML dengan data dari pengguna. Ini menutup vektor stored XSS.
 */

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * h('button', { class: '...', onclick: fn, dataset: { id } }, ['Teks', childNode])
 * - Atribut `on*` hanya menerima FUNCTION (dipasang via addEventListener).
 * - Atribut `dataset` dipasang via el.dataset.
 * - Atribut `style` menerima object.
 * - Children boleh string (jadi text node), Node, array, null/false (diabaikan).
 */
export function h(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs || {})) {
    if (val === undefined || val === null || val === false) continue;
    if (key === 'class' || key === 'className') {
      el.className = String(val);
    } else if (key === 'dataset') {
      for (const [dk, dv] of Object.entries(val)) {
        if (dv !== undefined && dv !== null) el.dataset[dk] = String(dv);
      }
    } else if (key === 'style' && typeof val === 'object') {
      Object.assign(el.style, val);
    } else if (key.startsWith('on') && typeof val === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), val);
    } else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'selected' || key === 'readOnly') {
      el[key] = val;
    } else if (val === true) {
      el.setAttribute(key, '');
    } else {
      el.setAttribute(key, String(val));
    }
  }
  appendChildren(el, children);
  return el;
}

export function appendChildren(el, children) {
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === undefined || child === null || child === false) continue;
    if (Array.isArray(child)) {
      appendChildren(el, child);
    } else if (child instanceof Node) {
      el.appendChild(child);
    } else {
      el.appendChild(document.createTextNode(String(child)));
    }
  }
  return el;
}

export function clear(el) {
  while (el && el.firstChild) el.removeChild(el.firstChild);
  return el;
}

export function setChildren(el, children) {
  clear(el);
  appendChildren(el, children);
  return el;
}

export function qs(selector, root = document) {
  return root.querySelector(selector);
}

export function qsa(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

/** Hanya izinkan URL http(s) — memblokir javascript:, data:, vbscript:, dll. */
export function safeHttpUrl(raw) {
  if (!raw) return '';
  try {
    const u = new URL(String(raw).trim(), window.location.origin);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
  } catch {
    /* ignore */
  }
  return '';
}
