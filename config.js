// Konfigurasi koneksi Supabase (project: stock-opname, region ap-southeast-1).
// Hanya berisi URL + publishable/anon key (aman untuk klien; akses data tetap
// lewat RPC SECURITY DEFINER + RLS tanpa policy di seluruh tabel).
// Kosongkan url untuk memaksa mode lokal (data hanya di perangkat).
window.SO_SUPABASE_CONFIG = {
  url: 'https://fizzzcpyniqxncogiedj.supabase.co',
  anonKey: 'sb_publishable_aeLQ6SJfOHzq-SpSVjBfXA_ZWoroF-o',
};
