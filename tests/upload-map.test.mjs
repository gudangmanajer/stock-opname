/** Tes pemetaan kolom file upload (master data) — tanpa DOM/xlsx. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UPLOAD_KINDS, UPLOAD_COLUMNS, mapUploadRows, templateCsv, parseNumber } from '../src/core/masterData.js';

test('stok harian: header fleksibel + angka gaya Indonesia', () => {
  const { rows, errors } = mapUploadRows(UPLOAD_KINDS.STOCK, [
    { 'Kode Barang': 'BRG-1', 'Nama Barang': 'Baut 10 mm', Kategori: 'Fastener', Satuan: 'Pcs', Qty: '1.250', 'Harga Jual': 'Rp 2.500,50' },
    { kode_barang: 'BRG-2', nama_barang: 'Mur 10 mm', kategori: '', satuan: '', qty: '', harga_jual: '' },
  ]);
  assert.equal(errors.length, 0);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].qty, 1250);
  assert.equal(rows[0].price, 2500.5);
  assert.equal(rows[1].baseUnit, 'Pcs', 'satuan kosong default Pcs');
  assert.equal(rows[1].qty, 0);
});

test('stok harian: baris tanpa kode / qty negatif dilaporkan, duplikat ditolak', () => {
  const { rows, errors, skipped } = mapUploadRows(UPLOAD_KINDS.STOCK, [
    { 'Kode Barang': '', 'Nama Barang': 'Tanpa kode' },
    { 'Kode Barang': 'X1', 'Nama Barang': 'Minus', Qty: '-5' },
    { 'Kode Barang': 'X2', 'Nama Barang': 'A', Qty: '1' },
    { 'Kode Barang': 'X2', 'Nama Barang': 'A lagi', Qty: '2' },
    {},
  ]);
  assert.equal(rows.length, 1);
  assert.equal(skipped, 1, 'baris kosong dilewati diam-diam');
  assert.equal(errors.length, 3);
  assert.match(errors.join(' '), /Kode Barang wajib/);
  assert.match(errors.join(' '), /Qty tidak boleh negatif/);
  assert.match(errors.join(' '), /duplikat/);
});

test('sebaran area: satu SKU boleh banyak area; "A-01:Sub A" juga diterima', () => {
  const { rows, errors } = mapUploadRows(UPLOAD_KINDS.LOCATIONS, [
    { 'Kode Barang': 'BRG-1', 'Nama Barang': 'Baut', Area: 'A-01', 'Sub Gudang': 'Sub A' },
    { 'Kode Barang': 'BRG-1', 'Nama Barang': 'Baut', Area: 'B-01', 'Sub Gudang': 'Sub B' },
    { 'Kode Barang': 'BRG-1', 'Nama Barang': 'Baut', Area: 'C-01:Sub C' },
    { 'Kode Barang': 'BRG-1', 'Nama Barang': 'Baut', Area: 'A-01', 'Sub Gudang': 'Sub A' },
    { 'Kode Barang': 'BRG-9', 'Nama Barang': 'Tanpa lokasi' },
  ]);
  assert.equal(errors.length, 1, 'baris tanpa area/sub gudang ditolak');
  assert.equal(rows.length, 3, 'duplikat persis dilewati');
  assert.deepEqual(rows.map((r) => r.areaCode), ['A-01', 'B-01', 'C-01']);
  assert.equal(rows[2].subWarehouseName, 'Sub C');
});

test('master konversi: kolom TBA wajib angka > 0', () => {
  const { rows, errors } = mapUploadRows(UPLOAD_KINDS.CONVERSIONS, [
    { 'Kode Barang': 'BRG-1', Satuan: 'Box', TBA: '12' },
    { 'Kode Barang': 'BRG-1', Satuan: 'Dus', tba: '0' },
    { 'Kode Barang': 'BRG-1', Satuan: '', TBA: '4' },
  ]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { sku: 'BRG-1', unit: 'Box', factorToBase: 12 });
  assert.equal(errors.length, 2);
  assert.match(errors.join(' '), /Satuan wajib/);
  assert.match(errors.join(' '), /TBA \(faktor ke satuan dasar\)/);
});

test('parseNumber menangani pemisah ribuan & desimal', () => {
  assert.equal(parseNumber('1.234,56'), 1234.56);
  assert.equal(parseNumber('1,234.56'), 1234.56);
  assert.equal(parseNumber('12,5'), 12.5);
  assert.equal(parseNumber('1.234.567'), 1234567);
  assert.equal(parseNumber(''), 0);
  assert.ok(Number.isNaN(parseNumber('abc', NaN)));
});

test('template CSV memakai header yang didokumentasikan', () => {
  const csv = templateCsv(UPLOAD_KINDS.CONVERSIONS);
  assert.equal(csv.split('\n')[0], UPLOAD_COLUMNS.conversions.join(','));
  assert.match(csv, /Box/);
});
