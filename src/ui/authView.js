/** Layar autentikasi: login PIN, klaim admin pertama, ganti PIN wajib, pengaturan koneksi. */
import { h, clear } from '../utils/html.js';
import { refreshIcons, icon } from './view.js';
import { ROLE_LABEL, validateNewPin } from '../core/constants.js';
import { formatDateTime } from '../utils/format.js';

function field(label, input) {
  return h('div', {}, [
    h('label', { class: 'text-[11px] font-bold text-slate-600', for: input.id }, label),
    input,
  ]);
}

function screenShell(children) {
  return h('div', { class: 'bg-white w-full max-w-sm rounded-2xl p-5 shadow-2xl space-y-3.5 mx-auto' }, children);
}

export function renderAuthScreen(container, opts) {
  clear(container);
  const {
    mode, users, busy = false, error = '', onSubmit, onOpenConnection, onLogout,
    connectionInfo, user, selectedUserId = '', canDemo = false, onEnterDemo,
  } = opts;

  if (mode === 'claim-admin') {
    container.appendChild(buildClaimAdmin({ busy, error, onSubmit, onOpenConnection, canDemo, onEnterDemo }));
  } else if (mode === 'force-change-pin') {
    container.appendChild(buildForceChangePin({ busy, error, onSubmit, onLogout, user }));
  } else {
    container.appendChild(buildLogin({ users, busy, error, onSubmit, onOpenConnection, connectionInfo, selectedUserId, canDemo, onEnterDemo }));
  }
  container.classList.remove('hidden');
  refreshIcons(container);
}

function buildLogin({ users, busy, error, onSubmit, onOpenConnection, connectionInfo, selectedUserId = '', canDemo = false, onEnterDemo }) {
  const select = h('select', {
    id: 'loginUserSelect', class: 'w-full mt-1 border border-slate-300 rounded-xl px-3 py-2.5 text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-blue-500',
    'aria-label': 'Pilih user',
  }, [
    h('option', { value: '' }, '-- Pilih User --'),
    ...(users || []).map((u) => h('option', { value: u.id, selected: u.id === selectedUserId }, `${u.name} (${ROLE_LABEL[u.role] || u.role} • ${u.warehouseCode})`)),
  ]);
  if (selectedUserId) select.value = selectedUserId;
  const pin = h('input', {
    id: 'loginPinInput', type: 'password', inputmode: 'numeric', maxlength: '6', autocomplete: 'off',
    placeholder: 'Masukkan PIN 6 digit', 'aria-label': 'PIN',
    class: 'w-full mt-1 border border-slate-300 rounded-xl px-3 py-2.5 text-sm font-semibold tracking-widest focus:outline-none focus:ring-2 focus:ring-blue-500',
  });
  const errEl = h('p', { class: 'hidden text-[11px] font-semibold text-rose-600', role: 'alert' }, '');
  if (error) { errEl.textContent = error; errEl.classList.remove('hidden'); }

  const submit = () => {
    const uid = select.value;
    const pinVal = pin.value.trim();
    if (!uid) { errEl.textContent = 'Pilih user terlebih dahulu.'; errEl.classList.remove('hidden'); return; }
    if (!/^\d{4,6}$/.test(pinVal)) { errEl.textContent = 'PIN harus berupa angka.'; errEl.classList.remove('hidden'); return; }
    onSubmit(uid, pinVal);
  };
  pin.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') submit(); });

  return screenShell([
    h('div', { class: 'text-center' }, [
      h('div', { class: 'w-12 h-12 rounded-2xl bg-blue-100 text-blue-600 mx-auto flex items-center justify-center mb-2' }, [icon('shield-check', 'w-6 h-6')]),
      h('h2', { class: 'text-base font-extrabold text-slate-800' }, 'Login Stock Opname'),
      h('p', { class: 'text-xs text-slate-500' }, 'Pilih user lalu masukkan PIN Anda.'),
    ]),
    h('div', { class: 'space-y-2.5' }, [
      field('Pilih User', select),
      field('PIN', pin),
      errEl,
    ]),
    h('button', { type: 'button', disabled: busy, onclick: submit, class: 'w-full bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-bold text-xs py-3 rounded-xl transition' }, busy ? 'Memproses…' : 'Masuk'),
    h('div', { class: 'flex items-center justify-between text-[10px] text-slate-400 pt-1' }, [
      h('span', {}, connectionInfo || 'Mode lokal'),
      h('button', { type: 'button', class: 'font-bold text-blue-600 hover:underline', onclick: onOpenConnection }, 'Pengaturan koneksi'),
    ]),
    canDemo ? h('div', { class: 'bg-amber-50 border border-amber-200 rounded-xl p-2.5 space-y-1.5' }, [
      h('p', { class: 'text-[10px] font-bold text-amber-800' }, 'Belum punya data? Coba mode demo'),
      h('p', { class: 'text-[10px] text-amber-700' }, 'Data contoh tersimpan lokal di perangkat ini (PIN semua user: 482913). Tidak mengubah database.'),
      h('button', { id: 'btnEnterDemo', type: 'button', class: 'w-full bg-amber-400 hover:bg-amber-300 text-slate-900 font-bold text-xs py-2 rounded-xl', onclick: onEnterDemo }, 'Masuk Mode Demo'),
    ]) : null,
  ]);
}

function buildClaimAdmin({ busy, error, onSubmit, onOpenConnection, canDemo = false, onEnterDemo }) {
  const name = h('input', { id: 'claimName', type: 'text', maxlength: '80', autocomplete: 'off', placeholder: 'Nama admin', class: 'w-full mt-1 border border-slate-300 rounded-xl px-3 py-2.5 text-xs font-semibold' });
  const whCode = h('input', { id: 'claimWhCode', type: 'text', maxlength: '16', autocomplete: 'off', value: 'PCL', placeholder: 'Kode gudang', class: 'w-full mt-1 border border-slate-300 rounded-xl px-3 py-2.5 text-xs font-semibold uppercase' });
  const whName = h('input', { id: 'claimWhName', type: 'text', maxlength: '80', autocomplete: 'off', placeholder: 'Nama gudang (mis. Gudang Poncol)', class: 'w-full mt-1 border border-slate-300 rounded-xl px-3 py-2.5 text-xs font-semibold' });
  const pin = h('input', { id: 'claimPin', type: 'password', inputmode: 'numeric', maxlength: '6', autocomplete: 'off', placeholder: 'PIN 6 digit', class: 'w-full mt-1 border border-slate-300 rounded-xl px-3 py-2.5 text-xs font-semibold tracking-widest' });
  const pin2 = h('input', { id: 'claimPin2', type: 'password', inputmode: 'numeric', maxlength: '6', autocomplete: 'off', placeholder: 'Ulangi PIN', class: 'w-full mt-1 border border-slate-300 rounded-xl px-3 py-2.5 text-xs font-semibold tracking-widest' });
  const errEl = h('p', { class: 'hidden text-[11px] font-semibold text-rose-600', role: 'alert' }, '');
  if (error) { errEl.textContent = error; errEl.classList.remove('hidden'); }

  const submit = () => {
    const pinVal = pin.value.trim();
    const v = validateNewPin(pinVal);
    if (!name.value.trim()) { errEl.textContent = 'Nama admin wajib diisi.'; errEl.classList.remove('hidden'); return; }
    if (!/^[A-Za-z0-9_-]{2,16}$/.test(whCode.value.trim())) { errEl.textContent = 'Kode gudang 2–16 karakter (huruf/angka/-/_).'; errEl.classList.remove('hidden'); return; }
    if (!v.ok) { errEl.textContent = v.message; errEl.classList.remove('hidden'); return; }
    if (pinVal !== pin2.value.trim()) { errEl.textContent = 'Konfirmasi PIN tidak sama.'; errEl.classList.remove('hidden'); return; }
    onSubmit({ name: name.value.trim(), warehouseCode: whCode.value.trim(), warehouseName: whName.value.trim(), pin: pinVal });
  };
  pin2.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') submit(); });

  return screenShell([
    h('div', { class: 'text-center' }, [
      h('div', { class: 'w-12 h-12 rounded-2xl bg-amber-100 text-amber-600 mx-auto flex items-center justify-center mb-2' }, [icon('shield-alert', 'w-6 h-6')]),
      h('h2', { class: 'text-base font-extrabold text-slate-800' }, 'Setup Admin Pertama'),
      h('p', { class: 'text-xs text-slate-500' }, 'Belum ada user. Buat akun Admin dengan PIN 6 digit (bukan 123456/berurutan).'),
    ]),
    field('Nama Admin', name),
    h('div', { class: 'grid grid-cols-2 gap-2' }, [
      field('Kode Gudang', whCode),
      field('Nama Gudang', whName),
    ]),
    h('div', { class: 'grid grid-cols-2 gap-2' }, [
      field('PIN Baru', pin),
      field('Ulangi PIN', pin2),
    ]),
    errEl,
    h('button', { type: 'button', disabled: busy, onclick: submit, class: 'w-full bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-bold text-xs py-3 rounded-xl transition' }, busy ? 'Menyimpan…' : 'Buat Admin & Masuk'),
    canDemo ? h('div', { class: 'bg-amber-50 border border-amber-200 rounded-xl p-2.5 space-y-1.5' }, [
      h('p', { class: 'text-[10px] font-bold text-amber-800' }, 'Ingin mencoba dulu?'),
      h('button', { id: 'btnEnterDemo', type: 'button', class: 'w-full bg-amber-400 hover:bg-amber-300 text-slate-900 font-bold text-xs py-2 rounded-xl', onclick: onEnterDemo }, 'Masuk Mode Demo'),
    ]) : null,
    h('button', { type: 'button', class: 'w-full text-[10px] font-bold text-blue-600 hover:underline', onclick: onOpenConnection }, 'Pengaturan koneksi'),
  ]);
}

function buildForceChangePin({ busy, error, onSubmit, onLogout, user }) {
  const pin1 = h('input', { id: 'fcpNewPin', type: 'password', inputmode: 'numeric', maxlength: '6', autocomplete: 'off', placeholder: 'PIN baru 6 digit', class: 'w-full border border-slate-300 rounded-xl px-3 py-2.5 text-xs tracking-widest' });
  const pin2 = h('input', { id: 'fcpConfirmPin', type: 'password', inputmode: 'numeric', maxlength: '6', autocomplete: 'off', placeholder: 'Ulangi PIN baru', class: 'w-full border border-slate-300 rounded-xl px-3 py-2.5 text-xs tracking-widest' });
  const errEl = h('p', { class: 'hidden text-[11px] font-semibold text-rose-600', role: 'alert' }, '');
  if (error) { errEl.textContent = error; errEl.classList.remove('hidden'); }
  const submit = () => {
    const v = validateNewPin(pin1.value.trim());
    if (!v.ok) { errEl.textContent = v.message; errEl.classList.remove('hidden'); return; }
    if (pin1.value.trim() !== pin2.value.trim()) { errEl.textContent = 'Konfirmasi PIN tidak sama.'; errEl.classList.remove('hidden'); return; }
    onSubmit(pin1.value.trim());
  };
  pin2.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') submit(); });
  return screenShell([
    h('div', { class: 'text-center' }, [
      h('div', { class: 'w-12 h-12 rounded-2xl bg-amber-100 text-amber-600 mx-auto flex items-center justify-center mb-2' }, [icon('key-round', 'w-6 h-6')]),
      h('h2', { class: 'text-base font-extrabold text-slate-800' }, 'Ganti PIN Wajib'),
      h('p', { class: 'text-xs text-slate-500' }, `Halo ${user?.name || ''}, PIN awal Anda harus diganti sebelum melanjutkan.`),
    ]),
    h('div', { class: 'space-y-2' }, [pin1, pin2, errEl]),
    h('button', { type: 'button', disabled: busy, onclick: submit, class: 'w-full bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-bold text-xs py-3 rounded-xl' }, busy ? 'Menyimpan…' : 'Simpan PIN & Lanjut'),
    h('button', { type: 'button', onclick: onLogout, class: 'w-full bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs py-2.5 rounded-xl' }, 'Keluar'),
  ]);
}

export function renderConnectionScreen(container, { current, onSave, onBack, hasConfig, demoActive = false, onToggleDemo }) {
  clear(container);
  const url = h('input', { id: 'connUrl', type: 'url', placeholder: 'https://xxxx.supabase.co', value: current?.url || '', class: 'w-full mt-1 border border-slate-300 rounded-xl px-3 py-2 text-xs font-semibold' });
  const key = h('input', { id: 'connKey', type: 'text', placeholder: 'Publishable / anon key', value: current?.anonKey || '', class: 'w-full mt-1 border border-slate-300 rounded-xl px-3 py-2 text-xs font-mono' });
  const msg = h('p', { class: 'text-[11px] text-slate-500' }, 'Kosongkan URL untuk memakai mode lokal (data tersimpan di perangkat ini saja).');
  const errEl = h('p', { class: 'hidden text-[11px] font-semibold text-rose-600' }, '');

  const save = () => {
    const u = url.value.trim();
    const k = key.value.trim();
    if ((u && !/^https:\/\//i.test(u)) || (k && !u)) {
      errEl.textContent = 'URL harus https:// dan key wajib diisi bila URL diisi.';
      errEl.classList.remove('hidden');
      return;
    }
    onSave({ url: u, anonKey: u ? k : '' });
  };

  container.appendChild(screenShell([
    h('div', { class: 'text-center' }, [
      h('div', { class: 'w-12 h-12 rounded-2xl bg-slate-100 text-slate-600 mx-auto flex items-center justify-center mb-2' }, [icon('database', 'w-6 h-6')]),
      h('h2', { class: 'text-base font-extrabold text-slate-800' }, 'Pengaturan Koneksi'),
      h('p', { class: 'text-xs text-slate-500' }, hasConfig ? 'Terhubung ke database Supabase.' : 'Saat ini berjalan dalam mode lokal.'),
    ]),
    field('Supabase URL', url),
    field('Anon / Publishable Key', key),
    msg,
    errEl,
    h('button', { type: 'button', onclick: save, class: 'w-full bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs py-3 rounded-xl' }, 'Simpan & Muat Ulang'),
    onToggleDemo ? h('button', { id: 'btnToggleDemo', type: 'button', onclick: onToggleDemo, class: `w-full font-bold text-xs py-2.5 rounded-xl ${demoActive ? 'bg-slate-100 hover:bg-slate-200 text-slate-700' : 'bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200'}` },
      demoActive ? 'Keluar dari Mode Demo' : 'Coba Mode Demo (data contoh lokal)') : null,
    h('button', { type: 'button', onclick: onBack, class: 'w-full bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs py-2.5 rounded-xl' }, 'Kembali'),
  ]));
  container.classList.remove('hidden');
  refreshIcons(container);
}

export function describeConnection(info) {
  if (!info) return 'Mode lokal';
  if (info.kind === 'cloud') return 'Cloud: Supabase (skema v2)';
  if (info.kind === 'authonly') return 'Cloud (auth only) + data lokal';
  if (info.demo) return 'Mode demo (lokal)';
  return 'Mode lokal';
}

export function formatLockMessage(lockedUntil) {
  return `Terlalu banyak percobaan. Coba lagi setelah ${formatDateTime(lockedUntil)}.`;
}
