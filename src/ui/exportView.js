/** Sheet menu Ekspor: CSV, JSON, Rekap CSV, Rekap PDF (cetak), plus info blind count. */
import { h, clear } from '../utils/html.js';
import { refreshIcons, openModal, closeModal } from './view.js';
import { buildCsv, buildJson, buildSummaryCsv, buildSummaryHtml } from '../core/index.js';

export function renderExportSheet(container, {
  session, perms, user, warehouseName, onExportCsv, onExportJson, onExportSummaryCsv, onExportSummaryPdf, onClose,
}) {
  const includeSystemQty = Boolean(perms?.canExportSystemQty);
  const itemCount = session?.items?.length || 0;
  const btn = (id, label, sub, onclick, tone = 'blue') => h('button', {
    id, type: 'button', onclick,
    class: `w-full text-left border rounded-xl px-3 py-2.5 transition ${tone === 'emerald' ? 'border-emerald-200 bg-emerald-50 hover:bg-emerald-100' : 'border-slate-200 bg-white hover:bg-blue-50'}`,
  }, [
    h('span', { class: 'block text-xs font-extrabold text-slate-800' }, label),
    h('span', { class: 'block text-[10px] text-slate-500 mt-0.5' }, sub),
  ]);

  clear(container);
  container.appendChild(h('div', { class: 'space-y-3' }, [
    h('div', { class: 'flex items-start justify-between gap-2' }, [
      h('div', {}, [
        h('h3', { id: 'exportSheetTitle', class: 'text-sm font-extrabold text-slate-800' }, 'Ekspor Laporan'),
        h('p', { class: 'text-[11px] text-slate-500' }, `Sesi ${session?.code || '-'} • ${itemCount} item`),
      ]),
      h('button', { type: 'button', 'data-close-modal': 'exportSheetModal', class: 'text-slate-400 hover:text-slate-700 p-1', 'aria-label': 'Tutup' }, [
        h('i', { 'data-lucide': 'x', class: 'w-5 h-5' }),
      ]),
    ]),
    h('div', { class: `rounded-xl p-2.5 text-[10px] font-semibold border ${includeSystemQty ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-amber-50 border-amber-200 text-amber-800'}` },
      includeSystemQty
        ? 'Mode lengkap: kolom stok sistem & selisih disertakan.'
        : 'Mode blind count: kolom stok sistem & selisih TIDAK disertakan (sesuai izin role Anda).'),
    h('div', { class: 'space-y-2' }, [
      btn('btnExportCsv', 'Laporan Detail — CSV', 'Semua item, siap dibuka di Excel / Google Sheets', onExportCsv),
      btn('btnExportJson', 'Laporan Detail — JSON', 'Format data mentah untuk integrasi / arsip', onExportJson),
      btn('btnExportSummaryCsv', 'Rekap per Area — CSV', 'Jumlah item, progres, varian, terverifikasi per area', onExportSummaryCsv),
      btn('btnExportSummaryPdf', 'Rekap Ringkasan — PDF (cetak)', 'Buka halaman ringkasan rapi lalu simpan sebagai PDF', onExportSummaryPdf, 'emerald'),
    ]),
    h('button', { id: 'btnCloseExport', type: 'button', onclick: onClose, class: 'w-full bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs py-2.5 rounded-xl' }, 'Tutup'),
  ]));
  refreshIcons(container);
}

export function openExportSheetModal() {
  openModal('exportSheetModal');
}
export function closeExportSheetModal() {
  closeModal('exportSheetModal');
}

// Re-export agar modul lain bisa mengimpor helper ekspor dari satu tempat bila perlu.
export { buildCsv, buildJson, buildSummaryCsv, buildSummaryHtml };
