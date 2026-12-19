/** Helper UI: ikon Lucide (subset, bundled), toast, modal aksesibel (focus trap, Escape, backdrop). */
import { createIcons } from 'lucide';
import {
  LoaderCircle, Settings, KeyRound, LogOut, CalendarClock, MapPin, LayoutDashboard, ClipboardCheck,
  TriangleAlert, AlertTriangle, Package, Clock, ScanBarcode, Download, Search, Plus, X, Camera,
  ShieldCheck, ShieldAlert, Eye, EyeOff, User, Users, Lock, LockOpen, RefreshCw, Wifi, WifiOff,
  Info, Check, Trash2, Pencil, Save, RotateCcw, FileSpreadsheet, Upload, Database, Cloud, CloudOff,
  CircleAlert, CircleCheck, CircleX, Warehouse, Boxes, Calculator, History, BadgeCheck, ChevronDown,
  ListChecks, PackagePlus, ArrowLeftRight, Scale, LogIn, Minus, FileDown, Smartphone, Filter,
  CircleHelp, Ban, UserPlus, UserCog, Building2,
} from 'lucide';

const ICONS = {
  LoaderCircle, Settings, KeyRound, LogOut, CalendarClock, MapPin, LayoutDashboard, ClipboardCheck,
  TriangleAlert, AlertTriangle, Package, Clock, ScanBarcode, Download, Search, Plus, X, Camera,
  ShieldCheck, ShieldAlert, Eye, EyeOff, User, Users, Lock, LockOpen, RefreshCw, Wifi, WifiOff,
  Info, Check, Trash2, Pencil, Save, RotateCcw, FileSpreadsheet, Upload, Database, Cloud, CloudOff,
  CircleAlert, CircleCheck, CircleX, Warehouse, Boxes, Calculator, History, BadgeCheck, ChevronDown,
  ListChecks, PackagePlus, ArrowLeftRight, Scale, LogIn, Minus, FileDown, Smartphone, Filter,
  CircleHelp, Ban, UserPlus, UserCog, Building2,
};

export function icon(name, className = 'w-4 h-4') {
  const el = document.createElement('i');
  el.setAttribute('data-lucide', name);
  el.className = className;
  return el;
}

/** Ganti semua elemen <i data-lucide> di dalam root menjadi SVG. */
export function refreshIcons(root = document) {
  try {
    createIcons({ icons: ICONS, root });
  } catch (err) {
    console.warn('[icons]', err);
  }
}

let toastTimer = null;
export function showToast(message, { duration = 2600, tone = 'default' } = {}) {
  const el = document.getElementById('toastBox');
  if (!el) return;
  el.textContent = message;
  el.className = `absolute top-16 left-1/2 -translate-x-1/2 z-[60] text-white text-xs font-semibold px-4 py-2 rounded-full shadow-xl max-w-[90%] text-center ${
    tone === 'error' ? 'bg-rose-600' : tone === 'success' ? 'bg-emerald-600' : 'bg-slate-900'
  }`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = 'hidden';
  }, duration);
}

/* ---------------- Modal aksesibel ---------------- */
const modalState = new Map(); // id -> { lastFocused, keyHandler }

function focusables(root) {
  return Array.from(root.querySelectorAll(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )).filter((el) => el.offsetParent !== null || el === document.activeElement);
}

export function openModal(id, { focusEl = null } = {}) {
  const modal = document.getElementById(id);
  if (!modal) return;
  if (!modalState.has(id)) {
    modalState.set(id, { lastFocused: document.activeElement, keyHandler: null });
  }
  modal.hidden = false;
  const target = focusEl && typeof focusEl === 'string'
    ? modal.querySelector(focusEl)
    : (modal.querySelector('[data-autofocus]') || focusables(modal)[0]);
  if (target && typeof target.focus === 'function') {
    setTimeout(() => target.focus(), 30);
  }
}

export function closeModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.hidden = true;
  const st = modalState.get(id);
  if (st) {
    if (st.lastFocused && typeof st.lastFocused.focus === 'function') {
      try { st.lastFocused.focus(); } catch { /* ignore */ }
    }
    modalState.delete(id);
  }
}

export function closeAllModals() {
  document.querySelectorAll('.modal-backdrop').forEach((m) => {
    if (!m.hidden) closeModal(m.id);
  });
}

export function setupModalAccessibility() {
  // Klik backdrop untuk menutup
  document.addEventListener('mousedown', (ev) => {
    if (ev.target.classList && ev.target.classList.contains('modal-backdrop')) {
      closeModal(ev.target.id);
    }
  });
  // Tombol [data-close-modal]
  document.addEventListener('click', (ev) => {
    const btn = ev.target.closest && ev.target.closest('[data-close-modal]');
    if (btn) closeModal(btn.getAttribute('data-close-modal'));
  });
  // Escape + focus trap
  document.addEventListener('keydown', (ev) => {
    const open = Array.from(document.querySelectorAll('.modal-backdrop')).filter((m) => !m.hidden);
    if (open.length === 0) return;
    const top = open[open.length - 1];
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeModal(top.id);
      return;
    }
    if (ev.key === 'Tab') {
      const list = focusables(top);
      if (list.length === 0) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      } else if (!top.contains(document.activeElement)) {
        ev.preventDefault();
        first.focus();
      }
    }
  });
}
