# Prospex — User Guide

Panduan lengkap penggunaan Prospex dari instalasi hingga close deals pertama.

---

## Daftar Isi

1. [Instalasi & Setup](#1-instalasi--setup)
2. [Konfigurasi AI Provider](#2-konfigurasi-ai-provider)
3. [Membuat Campaign](#3-membuat-campaign)
4. [Memantau Progress Pencarian](#4-memantau-progress-pencarian)
5. [Mengelola Leads](#5-mengelola-leads)
6. [Brief Pemasaran](#6-brief-pemasaran)
7. [Gaya AI: pesan dengan suara Anda](#7-gaya-ai-pesan-dengan-suara-anda)
8. [Kotak Keluar dan WhatsApp](#8-kotak-keluar-dan-whatsapp)
9. [CRM Alur Penjualan](#9-crm-alur-penjualan)
10. [Analytics](#10-analytics)
11. [Export Leads](#11-export-leads)
12. [Settings & Kunci akses](#12-settings--kunci-akses)
13. [Troubleshooting](#13-troubleshooting)

---

## 1. Instalasi & Setup

### Prasyarat

- Node.js 20+ (disarankan 22 LTS)
- pnpm 9+ — `npm install -g pnpm`
- Docker Desktop

> **Stack:** Next.js 16, NestJS 10, PostgreSQL 16, Redis 7

### Langkah instalasi

```bash
# Clone repo
git clone https://github.com/asiifdev/business-leads-ai-automation.git
cd business-leads-ai-automation

# Install semua dependencies
pnpm install

# Salin file konfigurasi
cp .env.example apps/api/.env
cp .env.example packages/database/.env
```

Edit `apps/api/.env` minimal dengan:

```env
DATABASE_URL="postgresql://prospex:prospex@localhost:5432/prospex"
OPENAI_API_KEY=sk-your-key-here   # boleh dikosongkan: fitur AI mati, scraping dan scoring tetap jalan
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_MODEL=gpt-4o-mini
EMBEDDING_MODEL=text-embedding-3-small   # untuk Gaya AI dan basis pengetahuan
```

### Jalankan infrastruktur

```bash
# Mulai PostgreSQL (dengan pgvector) + Redis
docker compose up -d

# Terapkan migrasi database
pnpm --filter @prospex/database db:deploy
pnpm --filter @prospex/database exec prisma generate

# Pasang browser untuk scraping Google Maps dan membaca situs (sekali saja)
pnpm --filter @prospex/api exec playwright install chromium
```

### Jalankan aplikasi

Buka dua terminal:

```bash
# Terminal 1 — Backend API (port 3001)
pnpm --filter @prospex/api dev

# Terminal 2 — Dashboard (port 3000)
pnpm --filter @prospex/web dev
```

Buka browser: **http://localhost:3000**

---

## 2. Konfigurasi AI Provider

Prospex mendukung penyedia AI mana pun yang kompatibel dengan API OpenAI. Draf pesan membutuhkan **model chat**, sedangkan Gaya AI dan basis pengetahuan juga membutuhkan **model pencari** (`EMBEDDING_MODEL`).

> **Dua tempat mengatur AI.** File `.env` server (`OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_BASE_URL`, `EMBEDDING_MODEL`) berlaku untuk semua bisnis dan butuh restart API. Di **Settings → AI Configuration** tiap bisnis bisa menyimpan kunci, model, model pencari, dan base URL sendiri; ini menggantikan `.env` untuk bisnis itu saja dan berlaku tanpa restart. Bisnis tanpa kunci sendiri memakai `.env`.

### OpenAI

```env
OPENAI_API_KEY=sk-proj-...
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_MODEL=gpt-4o-mini
EMBEDDING_MODEL=text-embedding-3-small
```

### OpenRouter (akses Claude, Gemini, Llama, dll.)

```env
OPENAI_API_KEY=sk-or-v1-...
OPENAI_BASE_URL=https://openrouter.ai/api/v1
OPENAI_MODEL=anthropic/claude-haiku-4-5
```

OpenRouter tidak menyediakan model pencari yang cocok untuk semua model, jadi periksa apakah `EMBEDDING_MODEL` yang Anda pilih tersedia.

### OpenCode Go (langganan) atau OpenCode bayar sesuai pemakaian

```env
OPENAI_API_KEY=oc_sk_...
OPENAI_BASE_URL=https://opencode.ai/inference/go/openai/v1
OPENAI_MODEL=qwen3.8-max
EMBEDDING_MODEL=text-embedding-3-small
```

OpenCode meminta setiap klien memperkenalkan diri dan mengirim ID sesi yang stabil di `x-opencode-session`. Prospex mengirim `Prospex/<version>` sebagai user agent, dan bila base URL berada di `opencode.ai` ia mengisi ID sesi yang diturunkan dari workspace (di-hash, tetap sama setelah restart, berbeda tiap bisnis), jadi tidak ada yang perlu diatur lagi. Untuk memakai nilai Anda sendiri, isi `OPENAI_EXTRA_HEADERS` dengan objek JSON, misalnya `{"x-opencode-session":"ses_example"}`. Hanya model berbayar atau langganan Go yang berfungsi dari luar OpenCode: ID model yang berakhiran `-free` mengembalikan 403. Kunci milik bisnis yang disimpan di Settings → AI mendapat header yang sama bila base URL-nya di `opencode.ai`; `OPENAI_EXTRA_HEADERS` sendiri hanya ada di `.env` server.

### Ollama (lokal, gratis, offline)

```bash
ollama pull gemma4              # model chat
ollama pull qwen3-embedding     # model embedding
```

```env
OPENAI_API_KEY=ollama
OPENAI_BASE_URL=http://localhost:11434/v1
OPENAI_MODEL=gemma4
EMBEDDING_MODEL=qwen3-embedding
```

Model lokal butuh sekitar 40 detik per draf (tergantung perangkat). Chat Anda tidak keluar dari mesin Anda.

> **Tanpa AI key:** pencarian, scoring (berbasis aturan), CRM, analytics, dan export tetap berfungsi penuh. Fitur AI (draf pesan, Gaya AI, basis pengetahuan) tidak aktif. Prospex tidak mengisinya dengan teks template.

---

## 3. Membuat Campaign

Campaign adalah unit kerja utama di Prospex. Satu campaign = satu batch pencarian leads.

### Cara cepat: biarkan AI mengisi form

Halaman **Kampanye baru** dibuka dengan bagian **Materi sumber** di sisi kiri. Di sana Anda memberi AI bahan untuk mengenal produk atau layanan Anda:

| Sumber | Cara | Catatan |
|--------|------|---------|
| **Situs web** | Isi alamat utama, mis. `https://perusahaananda.com`, lalu **Baca situs** | Cukup alamat utama. Prospex membaca `llms.txt`, sitemap, dan tautan di beranda, sampai 40 halaman, dan membuka halaman yang butuh JavaScript dengan browser sungguhan. Prosesnya berjalan di latar belakang; status tampil di daftar sumber. |
| **Teks** | Tab *Teks*, beri judul, tempel isi (daftar harga, FAQ, deskripsi) | Minimal 30 karakter |
| **Berkas** | Tab *Berkas*, pilih `.pdf`, `.docx`, `.md`, atau `.txt` | PDF dan DOCX maksimal 10 MB (PDF sampai 60 halaman); berkas teks 1 MB. PDF hasil scan (tanpa teks) ditolak: tempel teksnya. |

Lalu centang sumber yang ingin dipakai (sumber yang baru ditambahkan otomatis tercentang), tambahkan catatan bila perlu (tautan *Hal lain yang perlu diketahui AI*), dan tekan **Analisis dengan AI dan isi form**. Prosesnya berjalan di latar belakang dan memakan waktu beberapa menit dengan model lokal (sekitar 3 sampai 7 menit untuk gemma4): tombol menampilkan "tahap 1 dari 3", dan Anda boleh meninggalkan halaman lalu kembali. Kalau brief sudah pernah dibuat, tombol **Isi dari brief tersimpan (instan)** mengisi form saat itu juga tanpa menjalankan AI lagi; jalankan analisis ulang hanya kalau sumber Anda berubah.

Hasilnya:

- Form di sisi kanan terisi: nama kampanye, jenis bisnis target, lokasi, kata kunci pencarian, deskripsi layanan, gaya konten, dan bahasa. Setiap isian dari AI diberi tanda **AI**.
- Bagian yang tidak bisa ditentukan dari sumber (lokasi biasanya) **dibiarkan kosong** dan dicantumkan di kotak "Tidak ditemukan di sumber Anda".
- Isian yang sudah Anda ketik sendiri **tidak pernah ditimpa**.
- Periksa semuanya, koreksi yang kurang pas, lalu tekan **Mulai kampanye**.

Hasil analisis disimpan sebagai **Brief Pemasaran** (bagian 6), yang juga dipakai saat AI menilai lead dan menulis draf.

### Mengisi form sendiri

Anda tetap bisa mengisi form tanpa sumber:

| Field | Contoh | Keterangan |
|-------|--------|------------|
| Nama kampanye | "Rental kamera Solo Q4 2026" | Nama untuk identifikasi |
| Jenis bisnis target | rental kamera | **Jenis bisnis yang ingin Anda temukan**, bukan bidang usaha Anda sendiri. Teks bebas; tidak ada daftar tetap karena kategori Google Maps sangat beragam. |
| Negara | Mesir | Negara tempat kampanye mencari. Satu kampanye untuk satu negara; buat kampanye lain untuk negara berikutnya. Bawaannya Indonesia. |
| Lokasi | Solo | Kota/area target. Beberapa area dipisah koma, titik koma, `/`, `&`, `+`, "dan", atau baris baru. Kota yang Anda ketik dicari di kota itu sendiri (hasil lebih dari sekitar 50 km dari pusat kota dibuang). Di luar Indonesia, teks seperti "Austin, Texas" dicek dulu di Maps sebagai satu tempat dan baru dipecah bila bukan. Khusus Indonesia, ketik **Seluruh Indonesia** untuk satu pencarian per kota, dimulai dari kota terbesar. |
| Kata kunci pencarian | "sewa kamera" | Seperti yang Anda ketik di Google Maps. Boleh lebih dari satu. |
| Layanan / produk Anda | "Sistem manajemen sewa untuk rental kamera" | Apa yang Anda tawarkan kepada lead ini |
| Hasil maksimum | 20 | Jumlah lead target (10 sampai 1.500 di form; API menerima sampai 2.000). Untuk target besar pakai "Seluruh Indonesia" dan beberapa kata kunci. Kampanye berhenti begitu target tercapai. |
| Gaya konten | Seimbang | Profesional / Ramah / Seimbang / Santai |
| Bahasa | Indonesia | Bahasa draf pesan: Indonesia, Inggris, atau bahasa lain. Mengikuti negara (Indonesia: Indonesia, Mesir: Arab, Amerika Serikat: Inggris) sampai Anda memilih sendiri. |

Klik **Mulai kampanye**: sistem langsung mulai mencari di Google Maps dan menilai hasilnya.

### Tips kata kunci

- Sebut jenis tempat usaha seperti yang tertulis di Google Maps: `"toko handphone"`, `"klinik gigi"`, `"rental mobil"`.
- Jangan memakai nama layanan Anda sendiri (`"jasa pembuatan website"`) atau jabatan (`"manajer operasional"`): itu sesama penyedia jasa atau orangnya, bukan bisnis yang dicari di Maps. Prospex membuang isian seperti itu dari saran AI.
- Tambahkan beberapa kata kunci untuk jangkauan lebih luas.
- Spesifik lokasi: `"salon kecantikan menteng"` lebih baik dari `"salon"`.

### Syarat pencarian

Pencarian memakai browser Chromium di server. Pasang sekali dengan `pnpm --filter @prospex/api exec playwright install chromium`. Bila browser tidak ada atau pencarian gagal, campaign berstatus **Gagal** dengan pesan yang jelas. Prospex tidak pernah mengisi daftar lead dengan bisnis karangan.

---

## 4. Memantau Progress Pencarian

Setelah campaign dibuat, halaman detail campaign menampilkan progress secara real-time.

### Status campaign

| Status | Warna | Arti |
|--------|-------|------|
| `draft` | Abu-abu | Belum dimulai |
| `running` | Biru + spinner | Sedang pencarian & scoring |
| `completed` | Hijau | Selesai, leads tersedia |
| `failed` | Merah | Gagal. Penyebabnya ditampilkan (mis. browser belum terpasang); lihat juga log API |

### Progress bar

Progress diupdate otomatis setiap 2 detik:

- **0–30%** — Inisialisasi & pencarian
- **30–60%** — AI scoring semua leads
- **60–95%** — Menilai kecocokan tiap bisnis dengan penawaran Anda (butuh penyedia AI) dan menyiapkan catatan email dan telepon untuk lead prioritas HIGH
- **100%** — Selesai

---

## 5. Mengelola Leads

### Halaman Leads

Masuk ke **Leads** di sidebar untuk melihat semua leads dari semua campaign.

**Filter tersedia:**
- Kolom cari: nama, alamat, nomor telepon (mengetik "0812" juga menemukan nomor yang tersimpan sebagai 62812), website, email, kategori, dan wilayah
- Priority: HIGH / MEDIUM / LOW
- **Kualitas data**: Bisa diandalkan / Periksa dulu / Belum siap dihubungi. Lead yang tutup permanen, duplikat, tanpa kontak, atau nomornya tidak ada di WhatsApp dinilai rendah dan dilewati saat membuat draf massal. Tombol **Cek ulang data** menilai ulang semua lead (termasuk yang disimpan sebelum fitur ini) dan menandai bisnis yang sama di campaign lain.
- CRM Status: New / Contacted / Replied / Interested / Meeting / Won / Lost
- **Provinsi, Kabupaten/Kota, dan Kecamatan**: dihitung dari koordinat tiap lead (alamat Google Maps jarang menyebut kota). Tombol **Klasifikasi wilayah N lead** menjalankannya di latar belakang; lead dari scrape baru diproses otomatis. Layanan gratis yang dipakai membatasi satu permintaan per detik, jadi ratusan lead butuh beberapa menit. Atur `GEOCODER_URL` ke Nominatim sendiri agar lebih cepat.
- Tab **Daftar / Peta**: daftar dibagi per halaman ("Halaman 1 dari 17") dan peta menampilkan **semua** lead yang punya koordinat, bukan hanya halaman pertama.

### Membaca website dan halaman Instagram/Facebook

- **Cari kontak** (halaman lead atau campaign) membaca website bisnis: email, nomor WhatsApp, profil sosial, dan keterangan yang mereka tulis sendiri (deskripsi, jenis usaha, jam buka, alamat). Keterangan itu muncul di kartu "Ditemukan di website atau halaman mereka" dan dipakai penulis draf hanya sebagai latar.
- Lead **tanpa website** tetap bisa dibaca jika punya halaman Instagram atau Facebook publik (diisi sebagai website, atau tercatat di OpenStreetMap): yang dibaca hanya pratinjau publiknya (nama dan bio), lalu nomor dan email yang tertulis di bio. Halaman yang meminta login dilaporkan tidak bisa dibuka.
- Data tidak pernah menimpa isian dari Google Maps; hanya mengisi yang kosong, dan asal tiap isian dicatat.
- **Segarkan data lama** (halaman Leads) membaca ulang lead yang belum pernah dibaca atau lebih dari 90 hari, 50 per tekan. Sebelum draf massal dibuat, data lama juga dibaca ulang otomatis.

### Sumber lead dan impor file

- Di form campaign, **Cari di mana** memilih sumber: **Google Maps** (ada rating dan ulasan) dan/atau **OpenStreetMap** (gratis, menemukan bisnis yang tidak ada di Maps, hanya yang punya telepon, website atau email, tanpa rating; satu pencarian bisa makan waktu semenit). Sumber ketiga, **Overture Maps** (data tempat terbuka dari Meta, Foursquare dan lainnya; gratis), menemukan banyak usaha kecil yang hanya punya halaman Facebook, kebanyakan dengan nomor telepon; pencarian pertama setelah server menyala bisa beberapa menit (sekitar lima menit dalam uji kami), berikutnya hanya detik. Sumber dicoba berurutan; yang kedua hanya mengisi sisa target, dan bisnis yang sama dari dua sumber digabung jadi satu lead. Untuk OpenStreetMap, jenis usaha umum (restoran, bengkel, apotek, toko kamera) dikenali; untuk jenis lain tulis tag-nya, misalnya `craft=carpenter`.
- Di halaman campaign, **Impor file** menambahkan bisnis dari CSV atau Excel (.xlsx), maksimal 2.000 baris dan 5 MB. Kolom dikenali dari judulnya (Indonesia atau Inggris) dan bisa Anda ubah sebelum mengimpor; pratinjau menunjukkan berapa lead yang akan masuk dan apa yang dilewati. Lead hasil impor diperlakukan sama seperti hasil scrape (skor, cek duplikat, kualitas data, pembacaan kontak). Tab **Website** menerima daftar alamat website atau halaman Instagram/Facebook (maksimal 200): tiap alamat dibuka untuk menemukan nama dan keterangannya; yang tidak bisa dibuka atau berupa halaman parkir disebut di catatan campaign dan dilewati. Daftar sumber, biaya, syarat, dan situs yang sengaja tidak dibangun ada di `docs/lead-sources.md`.

### Prioritas leads

Skor (0–100) adalah **indeks urutan**, bukan prediksi penjualan. Ia membantu memilih siapa yang dihubungi lebih dulu.

| Skor | Prioritas | Artinya |
|------|-----------|---------|
| 70–100 | HIGH | Hubungi lebih dulu |
| 50–69 | MEDIUM | Masuk urutan standar |
| 0–49 | LOW | Hubungi kalau kapasitas ada |

### Dari mana skor berasal

Hanya dari data nyata hasil pencarian, ditambah satu penilaian AI. Tidak ada bobot industri atau kota yang ditulis tangan.

| Sinyal | Poin |
|--------|------|
| Dasar | 30 |
| Punya nomor telepon (bisa dihubungi) | +15 |
| Punya alamat | +3 |
| Rating (rata-rata Bayesian: rating dengan sedikit ulasan ditarik ke 4,0, sehingga 5,0 dari 1 ulasan tidak mengalahkan 4,5 dari ribuan ulasan) | +5 / +10 / +15 untuk 3,5 / 4,0 / 4,5 |
| Jumlah ulasan | +2 / +5 / +10 untuk 5 / 20 / 100 ulasan |
| **Kecocokan dengan penawaran Anda** (penilaian AI dari nama dan kategori Google Maps asli bisnis itu, terhadap penawaran dan brief Anda) | +20 tinggi, +8 sedang, −15 rendah, 0 bila tidak dinilai |

Alasan penilaian kecocokan ditampilkan di detail lead. Nama ikut dinilai: bisnis bernama "Rental Kamera X" dianggap relevan untuk sistem sewa walau kategori Maps-nya hanya "Toko Kamera". Penilaian ini butuh penyedia AI; model lokal kecil bisa keliru, karena itu alasannya selalu ditampilkan. Lead tanpa nomor telepon diberi catatan karena tidak bisa dihubungi lewat WhatsApp.

Kategori yang tampil di tiap lead adalah **kategori asli dari Google Maps** (bahasanya mengikuti bahasa antarmuka Maps).

---

## 6. Brief Pemasaran

Menu **Brief pemasaran** menampilkan apa yang Prospex ketahui tentang produk Anda: apa yang dijual, untuk siapa, apa pembedanya, dan apa buktinya. Brief ini ditulis AI **dari sumber Anda sendiri** (bagian 3) dan dibaca oleh setiap kampanye dan draf.

### Isi brief

Ringkasan (untuk mengisi kampanye), gambaran umum, audiens, masalah, pembeda, sudut pendekatan outreach per jenis bisnis (hipotesis untuk diuji, bukan fakta), keberatan yang mungkin muncul, bukti (angka, pelanggan, testimoni), penawaran (harga, ajakan bertindak), dan suara merek.

### Aturan agar tidak mengarang

- Fakta hanya dari sumber. Angka, nama pelanggan, testimoni, dan harga yang tidak ditemukan di sumber **dibuang** dan dicatat di kotak kuning **Informasi yang kurang**.
- Yang tidak bisa ditentukan dikosongkan, bukan ditebak. Isian kosong ditampilkan sebagai "Tidak ditemukan di sumber".
- Halaman ini menampilkan **halaman apa saja yang dibaca AI** (bagian bawah), sehingga Anda bisa menilai dasar brief.

### Mengedit dan membuat ulang

- Klik **Edit bagian** untuk mengubah semua bagian (daftar: satu butir per baris), lalu **Simpan perubahan**. Setiap simpan menaikkan nomor versi.
- Klik **Buat ulang** setelah menambah sumber atau catatan. Ini menggantikan brief sebelumnya.
- Model AI bisa salah menaruh isi (mis. harga di kolom lain). Brief adalah titik awal yang harus Anda periksa, terutama bagian bukti dan penawaran.

### Di mana brief dipakai

- **Form kampanye**: mengisi nama, jenis bisnis target, kata kunci, deskripsi, gaya, dan bahasa.
- **Skor lead**: dasar penilaian kecocokan.
- **Draf pesan**: sudut yang cocok dengan jenis bisnis lead, bukti yang boleh disebut (hanya yang ada di brief), dan kata yang dihindari.
- Sumber yang ditambahkan juga masuk basis pengetahuan, sehingga draf balasan bisa mengutip fakta Anda.

Detail teknis dan batas: [marketing-brief.md](marketing-brief.md) (bahasa Inggris).

---

## 7. Gaya AI: pesan dengan suara Anda

Fitur ini opsional, tapi membuat draf terdengar seperti Anda, bukan seperti asisten AI. Buka menu **Gaya AI**.

### Cara mengekspor chat

Di WhatsApp: buka sebuah chat, lalu **Lainnya → Ekspor chat → Tanpa media**. Hasilnya file `.txt` (atau `.zip`). Ulangi untuk beberapa percakapan, terutama dengan pelanggan. Makin banyak percakapan, makin akurat.

### Langkah di Prospex

1. Letakkan file ekspor di kotak unggah, lalu klik **Baca file**.
2. Pilih nama Anda dari daftar pengirim (yang paling banyak menulis sudah terpilih).
3. Klik **Pelajari gaya saya**. Dengan model lokal (Ollama) ini bisa memakan beberapa menit.
4. Coba di kotak **Coba satu pesan**: tempel pesan pelanggan dan lihat draf serta jejaknya (kebiasaan yang dipakai, contoh balasan Anda yang mirip, fakta yang ditemukan).

### Apa yang disimpan

Statistik cara menulis Anda dan pasangan "pesan pelanggan → balasan Anda" yang sudah dianonimkan (nomor, email, dan tautan diganti). **Chat asli tidak disimpan.** Tombol **Hapus** menghapus semuanya. Detail dan hasil uji ada di [ai-style.md](ai-style.md) (bahasa Inggris).

Butuh minimal 30 pesan Anda sendiri. Kalau Anda mengganti model pencari di pengaturan server, impor ulang chat Anda.

### Draf WhatsApp dan pesan lain

Pesan WhatsApp tidak lagi dibuat otomatis saat pencarian. Draf dibuat dari menu **Kotak Keluar** (bagian 8), memakai data nyata lead (rating, jumlah ulasan, belum punya website), gaya Anda, dan basis pengetahuan Anda. Di halaman detail lead tetap ada catatan email, LinkedIn, dan telepon yang dibuat AI untuk lead prioritas HIGH, kalau penyedia AI sudah diatur. Tanpa penyedia AI, Prospex tidak menampilkan teks bawaan.

---

## 8. Kotak Keluar dan WhatsApp

Menu **Kotak Keluar** adalah tempat semua pesan keluar. Prinsipnya: **setiap pesan berawal sebagai draf dan tidak terkirim sebelum Anda setujui.**

### Hubungkan WhatsApp

1. Klik **Hubungkan WhatsApp**. Kode QR muncul.
2. Di ponsel: WhatsApp → **Pengaturan → Perangkat tertaut → Tautkan perangkat**, lalu pindai.
3. Status berubah menjadi "Terhubung sebagai +62…".

Gunakan **nomor khusus bisnis**. Koneksi perangkat tertaut tidak resmi, dan WhatsApp bisa membatasi nomor yang dianggap otomatis. Prospex menurunkan risikonya, tapi tidak bisa menghilangkannya.

### Membuat dan meninjau draf

1. Tab **Tinjau** → pilih kampanye dan jumlah (maksimal 200) → **Buat draf**. Penulisan berjalan di latar belakang, jadi Anda boleh meninggalkan halaman. Model lokal butuh sekitar 40 detik per draf.
2. Untuk setiap draf: **Setujui**, **Sunting** (ubah teksnya dulu), atau **Tolak**. Tombol **Setujui semua** meminta konfirmasi dulu.
3. Draf yang bertanda kuning perlu dibaca teliti: memuat tautan, harga, diskon, atau teks yang terbaca seperti perintah untuk AI.
4. Yang disetujui pindah ke tab **Antrean** dan dikirim satu per satu. Anda masih bisa mengeluarkannya dari antrean.

Lead yang nomornya tidak valid, sudah pernah dihubungi, atau sudah berhenti dilewati otomatis. Setiap pesan pertama dan tindak lanjut diakhiri baris "balas STOP".

Pesan WhatsApp pertama tidak dibatasi jumlah karakternya; yang penting setiap kalimat berguna. Kalimat pertama menyebut siapa Anda dan apa yang ditawarkan dengan kata sehari-hari. Kalau yang Anda tawarkan **jasa** (misalnya agensi yang membuat sistem sesuai pesanan), pesan memperkenalkan perusahaan, menyebut cakupan layanannya dengan nama yang awam, lalu mengajak berdiskusi; tidak menawarkan "contoh tampilan" atau demo yang belum ada. Kalau yang Anda tawarkan **produk jadi**, pesan boleh menawarkan contoh atau demo. Dalam uji nyata, pesan yang langsung membuka dengan pertanyaan tanpa perkenalan dikira pelanggan yang mau menyewa. Baca setiap draf; model kecil kadang menafsirkan rating atau memakai kalimat kaku (draf seperti itu ditandai kuning).

### Format, lampiran, dan preview tautan

- **Format WhatsApp** dipertahankan: `*tebal*`, `_miring_`, `~coret~`, daftar dengan `- `, dan baris kosong antarparagraf. Outbox menampilkan setiap pesan sebagai gelembung WhatsApp: file atau kartu tautan di atas, teks di bawahnya, dan baris "balas STOP" sebagai catatan kecil.
- **Lampiran**: saat menyunting draf (atau di panel "Satu pesan untuk banyak lead") pilih **Unggah file**: PDF, JPG, PNG, WebP, MP4, DOCX, XLSX, atau PPTX, maksimal 16 MB. Jenis file dibaca dari isinya, bukan dari namanya. Teks pesan menjadi keterangan file; bila lebih dari 1.024 karakter (batas WhatsApp), teks dikirim sebagai pesan terpisah tepat setelah file. File yang masih dipakai pesan yang menunggu tidak bisa dihapus. Email belum mendukung lampiran.
- **Preview tautan**: tautan di dalam pesan otomatis mendapat kartu (judul, deskripsi, gambar) yang Anda lihat sebelum menyetujui. Matikan dengan kotak centang bila tidak mau. Halaman yang tidak bisa dibaca dikirim tanpa kartu.

### Satu pesan untuk banyak lead

Kalau hasil draf per lead mengecewakan dan Anda ingin satu pesan yang Anda atur sendiri untuk satu jenis bisnis (misalnya semua rental kebaya):

1. Di tab **Tinjau**, buka kartu **Satu pesan untuk banyak lead**.
2. **Pilih lead**: pilih *Jenis bisnis* (kategori Google Maps; angka di sampingnya = bisa dihubungi/total), atau cari nama (mis. "kebaya"). Lead yang tanpa kontak atau sudah dikirimi ditandai dan tidak bisa dipilih. Pakai **Pilih semua yang bisa dihubungi**.
3. **Tulis pesannya** sendiri, atau tekan **Tulis dengan AI untuk jenis bisnis ini** (satu kali panggilan AI untuk satu templat, bukan per lead), lalu sunting sesuka Anda. `{nama}` diganti nama bisnis tiap lead dan `{kategori}` jenisnya. Untuk email, isi juga subjek.
4. Tekan **Buat N draf**. Setiap lead mendapat drafnya sendiri di daftar Tinjau (WhatsApp otomatis diberi kalimat "balas STOP", email diberi footer). Anda tetap menyetujui seperti biasa; tidak ada yang terkirim sebelum itu.

Karena semua penerima mendapat teks yang sama, pakai `{nama}`, kirim per kelompok kecil, dan sebar beberapa hari supaya nomor tetap aman.

### Kecepatan pengiriman

Klik **Batas** untuk mengatur:

| Pengaturan | Bawaan | Catatan |
|-----------|--------|---------|
| Pesan per jam | 10 | 1 sampai 30. Makin rendah makin aman. |
| Pesan per hari | 80 | 1 sampai 200 |
| Jam tenang | 21:00 sampai 07:00 | Pesan menunggu sampai jam tenang selesai |
| Zona waktu | Asia/Jakarta | |
| Kode negara bawaan | 62 | Dipakai untuk nomor yang ditulis tanpa kode negara |

Jeda antar pesan diacak (0,6 sampai 1,4 kali rata-rata), dan "mengetik…" ditampilkan dulu sebelum tiap pesan terkirim. Dengan pengaturan bawaan, daftar 1.500 lead selesai sekitar **19 hari**. Menaikkan batas harian ke 140 mempercepatnya menjadi sekitar 11 hari. Pada 20 per jam dan 200 per hari, 1.000 lead selesai sekitar 5 hari. Pada 20 per jam satu pesan keluar kira-kira setiap tiga menit; antrean yang panjang memang lambat dengan sengaja. Mulailah dengan 30 sampai 50 lead, lihat berapa yang membalas dan apakah nomor tetap sehat, baru naikkan.

Prospex otomatis menjeda pengiriman setelah 3 kegagalan berturut-turut. Tombol **Jeda pengiriman** juga ada kalau Anda ingin berhenti sendiri.

### Balasan dan tindak lanjut

- **Lead membalas**: Prospex memahami maksudnya (tertarik, minta bertemu, tanya harga, pertanyaan, belum sekarang, tidak tertarik), memajukan statusnya (tidak pernah memundurkan), menandainya "menunggu jawaban Anda", membatalkan tindak lanjut yang tertunda, dan membuat **draf balasan** di tab Tinjau dengan pesan pelanggan dikutip di atasnya. Draf balasan ditulis sopan dan rendah hati (Anda pihak yang menawarkan): tanpa emoji, tanpa perintah, tanpa menebak sapaan. Anda tetap yang menyetujui, dan balasan yang disetujui **langsung dikirim, mendahului antrean pesan pertama** dan tidak terkena batas per jam.
- **Prospex membaca seluruh percakapan**: gelembung yang ditulis berdekatan (selisih paling lama 3 menit) dijawab sebagai satu pesan, sapaan otomatis toko dan chat lama hanya menjadi riwayat, keterangan foto dan kartu kontak ikut terbaca. Draf ditulis sekitar 20 detik setelah gelembung terakhir, **menggantikan draf lama** yang masih menunggu, dan tidak dibuat kalau Anda sudah menjawab.
- **Anda membalas dari ponsel sendiri**: pesan itu dicatat (hanya untuk nomor yang ada di daftar lead; chat pribadi lain diabaikan dan tidak disimpan), lead tidak lagi "menunggu jawaban Anda", draf yang basi ditarik, dan draf berikutnya tahu apa yang sudah Anda katakan. Pesan ini tidak dihitung ke batas kirim per jam dan per hari.
- **Dialihkan ke kontak lain** ("silakan hubungi management kami", atau mereka membagikan kartu kontak): balasannya ucapan terima kasih yang tetap (atau permintaan nomor), nomornya disimpan di riwayat aktivitas lead, dan tombol **Tambahkan sebagai lead** membuatnya sebagai lead sendiri, satu kali saja untuk nomor yang sama.
- **Sapaan otomatis toko** ("Terima kasih telah menghubungi…", "mohon menunggu", jam buka, menu panjang) dikenali dan hanya dicatat: status tidak berubah dan tidak dibuatkan draf.
- **Pelanggan menulis STOP** (atau "berhenti", "unsubscribe", dan sejenisnya, termasuk di dalam kalimat pendek seperti "Maaf kak belum ya STOP"): nomornya diblokir permanen, semua pesan yang menunggu dibatalkan, dan lead ditutup sebagai Gagal dengan alasan "Meminta berhenti (STOP)".
- **Lead diam**: Prospex membuat draf tindak lanjut setelah 3 hari, dan satu lagi 5 hari kemudian. Maksimal dua. Tombol **Cek tindak lanjut** menjalankannya sekarang.
- Pesan dari nomor yang tidak dikenal disimpan tapi tidak dijawab. WhatsApp kadang menyembunyikan nomor pengirim; pesan itu tampil di halaman **Alur Penjualan** di kartu "Pesan dari pengirim tak dikenal" dan tidak bisa dicocokkan dengan lead, jadi kalau isinya STOP, keluarkan bisnis itu dari daftar Anda secara manual.

### Tab "Perlu perhatian"

Berisi pesan yang gagal, misalnya "Number is not on WhatsApp" (nomor itu tidak bisa dihubungi) atau kegagalan kirim. **Coba lagi** muncul untuk yang layak dicoba ulang. Pesan yang terputus saat server restart ditandai gagal dan **tidak dikirim ulang otomatis**, karena mungkin sudah terkirim. Cek WhatsApp dulu.

Penjelasan teknis lengkap: [whatsapp-outbox.md](whatsapp-outbox.md) (bahasa Inggris).

---

### Kirim lewat email

Di Kotak Keluar, pilih **Email** di atas daftar pesan. Alurnya sama dengan WhatsApp: AI menulis draf dan subjek, Anda meninjau, mengubah, lalu menyetujui. Tidak ada yang terkirim tanpa persetujuan.

1. Tekan **Atur email** dan isi akun SMTP Anda (server, port, nama pengguna, sandi, alamat pengirim) serta **alamat surat** Anda. Alamat itu dicetak di bawah setiap email, dan banyak negara mewajibkannya. Banyak penyedia memerlukan *sandi aplikasi*, bukan sandi biasa.
2. Tekan **Uji koneksi**. Ini hanya login, tidak mengirim apa pun.
3. Tekan **Tulis draf**. Lead yang dapat diemail adalah yang alamatnya ditemukan di website mereka (lihat "Cari kontak" di halaman campaign dan lead).
4. Tinjau, setujui, dan email keluar satu per satu dengan jeda dan jam tenang.

Setiap email memuat tautan berhenti berlangganan. Orang yang berhenti tidak akan dikirimi lagi. Agar tautan itu bisa dibuka penerima, isi `PUBLIC_API_URL` di server dengan alamat https publik (mis. `https://api.contoh.com/api`). **Selama belum diisi, pengiriman email dihentikan dan persetujuan draf email ditolak**, dengan peringatan merah di panel Email. Email berformat: "Halo,", paragraf pendek, ajakan, "Salam,". Di panel Email Anda bisa mengisi **Tautan di email pertama** (opsional); sistem menambahkannya sebagai satu baris "Selengkapnya: …" sebelum "Salam,". Balasan masuk ke kotak masuk email Anda sendiri; Prospex belum membacanya. Atur SPF, DKIM dan DMARC pada domain pengirim, dan mulai dengan jumlah kecil. Rincian dan batasan: [email-channel.md](email-channel.md).

## 9. CRM Alur Penjualan

### Halaman Alur Penjualan: pantau sampai closing

Menu **Alur Penjualan** menunjukkan seluruh perjalanan lead:

- **Empat angka**: tingkat balasan, tingkat menang, nilai deal berjalan, nilai deal menang. Tingkat balasan hanya menghitung balasan manusia, bukan sapaan otomatis toko.
- **Tahap** dari Baru sampai Berhasil atau Gagal, dengan jumlah dan nilai deal.
- **Menunggu jawaban Anda**: lead yang membalas dan belum Anda tangani, dengan maksudnya (mis. "Menanyakan harga"). **Waktunya follow-up**: tanggal yang Anda atau sistem tetapkan sudah lewat. **Sepi**: dihubungi lebih dari 7 hari tanpa balasan.
- **Per kampanye**: jumlah lead, dihubungi, membalas, menang. **Alasan deal gagal**: dihitung dari kolom alasan.
- **Pesan dari pengirim tak dikenal** (bila ada).
- **Menunggu mereka**: lead yang sudah membalas (tahap Membalas sampai Proposal) dan **Anda yang terakhir menjawab**, tetapi sudah lebih dari 3 hari tidak ada balasan. Hanya pengingat untuk Anda; tidak ada draf otomatis, karena lead seperti ini sedang dalam proses (misalnya diminta mengisi formulir) dan bukan prospek dingin.
- **Baca ulang percakapan**: tombol di bagian atas halaman membaca ulang setiap percakapan secara utuh (termasuk balasan Anda dari ponsel). Pertama muncul **pratinjau**: berapa percakapan akan berubah, berapa yang sudah Anda balas, label baru, tahap yang naik, dan draf usang yang ditarik. Tidak ada yang berubah sampai Anda menekan **Terapkan**. Pratinjau juga menunjukkan dua hal yang paling penting: **lead yang hanya mengirim sapaan otomatis toko** (dikembalikan ke "Sudah dihubungi", karena itu bukan balasan) dan **nomor yang sudah meminta berhenti tetapi belum diblokir** (akan diblokir dan ditutup sebagai Gagal). Label yang sudah spesifik tidak pernah ditimpa "other". Tahap yang diberi otomatis dan ternyata tidak pernah tercapai (misalnya "Meeting" karena kata "jadwal") diturunkan, sedangkan tahap yang Anda pilih sendiri tidak pernah diturunkan. Percakapan yang berlanjut dengan jawaban Anda yang tidak terekam (diketik dari ponsel sebelum fitur perekaman ada) dibiarkan apa adanya dan dilaporkan sebagai "tidak lengkap". Di kartu "Menunggu jawaban Anda", tombol **Sudah saya jawab** di tiap baris menandai lead yang sudah Anda balas dari ponsel. Ucapan sopan ("Ok kk", "makasih ka") tidak dihitung menunggu jawaban. Hasilnya: lead yang sudah Anda balas tidak lagi menunggu, label sesuai isi percakapan, tahap hanya maju, dan draf untuk pesan yang sudah terlewati diganti draf baru bila masih ada yang perlu dijawab.

Di halaman detail lead, selain status ada **Nilai deal**, **Follow-up pada**, **Kenapa gagal?** (muncul saat status Gagal), dan tombol **Tandai balasan sudah ditangani**. Deal tidak pernah ditutup otomatis, kecuali permintaan berhenti (STOP) yang ditutup sebagai Gagal.

### Update status lead

Di halaman detail lead, panel **CRM Status** di kanan:

1. Pilih status baru dari dropdown
2. Klik **Update Status**

Status otomatis mencatat timestamp (misal: `contactedAt`, `repliedAt`, `closedAt`).

### Alur CRM yang disarankan

```
New → Contacted → Replied → Interested → Meeting → Proposal → Won
                                                 ↘ Lost
```

| Status | Kapan digunakan |
|--------|----------------|
| **New** | Baru ditemukan, belum dihubungi |
| **Contacted** | Sudah kirim pesan/email pertama |
| **Replied** | Prospek sudah reply/response |
| **Interested (Tertarik)** | Menyetujui tawaran Anda (mis. "boleh" atas tawaran contoh) atau meminta contoh/info. Naik otomatis dari balasan, tidak pernah mundur |
| **Meeting** | Sudah jadwal meeting/demo |
| **Proposal** | Sudah kirim penawaran |
| **Won** | Deal closed, jadi customer |
| **Lost** | Tidak jadi, tolak, atau tidak respon |

### Activity Log

Setiap perubahan status otomatis tercatat di **Activity Log** di panel kanan lead detail. Ini membantu tracking history komunikasi.

---

## 10. Analytics

Masuk ke **Analytics** di sidebar.

### Metrics utama

- **Total Leads** — seluruh leads dari semua campaign
- **Conversion Rate** — persentase leads yang jadi Won
- **Deals Won** — jumlah deal berhasil ditutup
- **Active Campaigns** — campaign yang running atau completed

### Chart

**Leads by Industry** — bar chart jumlah leads + average score per industri. Berguna untuk tahu industri mana paling banyak leads berkualitas.

**CRM Funnel** — pie chart distribusi leads di setiap stage pipeline. Kalau banyak di "Contacted" tapi sedikit "Replied", artinya pesan kurang engaging.

---

## 11. Export Leads

### Dari Campaign Detail

Di halaman `/campaigns/:id`, ada 3 tombol export:

| Format | Kegunaan |
|--------|----------|
| **CSV** | Import ke Excel, Google Sheets, CRM lain |
| **JSON** | Integrasi ke aplikasi / automation (Zapier, n8n) |
| **vCard** | Import langsung ke kontak HP / Outlook |

### Dari Leads List

Di halaman `/leads`, tombol **Export CSV** di pojok kanan atas mengexport semua leads.

### Format vCard

File `.vcf` bisa langsung dibuka di HP untuk save kontak:
- Nama bisnis
- Nomor telepon
- Alamat lengkap
- Website
- AI Score + Priority (di field Notes)

---

## 12. Settings & Kunci akses

### AI Configuration

**Settings → AI Configuration** — kunci, model chat, model pencari, dan base URL untuk bisnis yang sedang aktif. Disimpan terenkripsi di database, berlaku tanpa restart, dan kunci tidak pernah ditampilkan lagi setelah disimpan (kosongkan kolomnya untuk tetap memakai kunci yang ada). Tombol **Uji koneksi** membuat satu panggilan chat dan satu panggilan model pencari dengan pengaturan yang benar-benar dipakai. Bila model pencari diganti, sumber pengetahuan perlu **Indeks ulang** dan AI Style perlu diimpor ulang.

### Beberapa bisnis (bisnis)

Satu login bisa memegang banyak bisnis. Klik nama bisnis di kiri atas, pilih bisnis lain, atau **Bisnis baru**. Tiap bisnis punya brief pemasaran, AI Style, knowledge base, nomor WhatsApp, akun email, kunci AI, kampanye, lead, dan kunci API sendiri; tidak ada yang tercampur.

### Kunci akses Prospex

Untuk mengakses Prospex API dari tools eksternal (Zapier, n8n, custom scripts):

1. Settings → **Kunci akses Prospex**
2. Isi nama key (misal: "Zapier", "Production")
3. Klik **+**
4. **Salin key yang muncul sekarang** — tidak akan ditampilkan lagi
5. Gunakan sebagai Bearer token: `Authorization: Bearer px_...`

### Hapus API Key

Klik ikon trash di sebelah kanan key yang ingin dihapus. Key langsung non-aktif.

---

## 13. Troubleshooting

### API tidak bisa connect (frontend error)

```
Error: Failed to fetch http://localhost:3001/api/...
```

Pastikan API sudah jalan:
```bash
pnpm --filter @prospex/api dev
# Harus lihat: "Prospex API running on http://localhost:3001"
```

### Database error saat start API

```
Error: Can't reach database server at localhost:5432
```

Pastikan Docker berjalan:
```bash
docker compose up -d
docker ps   # harus ada prospex_db dan prospex_redis
```

### Campaign stuck di "running"

Refresh halaman — kalau masih running padahal sudah lama, restart API:
```bash
# Ctrl+C di terminal API, lalu:
pnpm --filter @prospex/api dev
```

### "Failed to fetch" saat analisis AI atau ada error 500 dari Ollama

- Analisis kini berjalan di latar belakang; kalau muncul "Failed to fetch", biasanya API sempat restart (mode `--watch` me-restart API tiap ada perubahan kode). Tunggu beberapa detik dan jalankan lagi. Halaman yang dibuka ulang melanjutkan analisis yang masih berjalan.
- Ollama hanya melayani satu permintaan sekaligus. Jangan menjalankan analisis, pengindeksan, dan pembuatan draf bersamaan. Ukuran konteks 16.384 token cukup (prompt terbesar sekitar 7.000) dan jauh lebih ringan daripada 131.072; di aplikasi Ollama atur *Context length*.
- Untuk kampanye berikutnya jangan analisis ulang: pakai **Isi dari brief tersimpan**.

### Email tidak terkirim padahal sudah disetujui

Panel Email menampilkan peringatan merah bila `PUBLIC_API_URL` belum berupa alamat https publik. Isi dengan alamat publik API lalu restart API. (`ALLOW_LOCAL_UNSUBSCRIBE=true` hanya untuk uji lokal ke kotak masuk Anda sendiri.)

### Prisma error setelah update schema

```bash
pnpm --filter @prospex/database db:deploy
pnpm --filter @prospex/database exec prisma generate
```

### Port 3000 atau 3001 sudah dipakai

```bash
# Cari proses yang pakai port
lsof -i :3000
lsof -i :3001

# Kill prosesnya
kill -9 <PID>
```

### Campaign gagal dengan pesan tentang browser

"The pencarian browser is not installed on the server": jalankan `pnpm --filter @prospex/api exec playwright install chromium` di server API, lalu jalankan ulang campaign. Pesan lain berarti Google Maps gagal dimuat atau berubah; coba lagi nanti atau kurangi jumlah kata kunci. Prospex tidak akan mengisi hasil dengan bisnis karangan.

### Situs tidak terbaca di Materi sumber

- Pesan "that address is not allowed": alamat mengarah ke jaringan internal atau lokal. Hanya situs publik (port 80 dan 443) yang bisa dibaca.
- Pesan "almost no text": situs memuat isinya dengan JavaScript. Prospex mencoba membukanya dengan browser; bila Chromium belum terpasang, pasang dulu, atau tempel teksnya.
- Situs dengan login atau yang memblokir bot tidak bisa dibaca: tempel teks atau unggah dokumen.
- PDF ditolak: mungkin hasil scan (tanpa teks), dilindungi kata sandi, atau lebih dari 60 halaman.
- Analisis AI sangat lama atau gagal dengan model lokal: aktifkan `OPENAI_REASONING_EFFORT=none` untuk model yang berpikir (gemma4, qwen3) dan kecilkan `BRIEF_SOURCE_CHARS` bila konteks modelnya kecil.

### Kode QR WhatsApp tidak muncul atau terus "Menghubungkan…"

- Pastikan server bisa keluar ke internet (WhatsApp Web memakai WebSocket).
- Klik **Putuskan**, lalu **Hubungkan WhatsApp** lagi. Kode berganti setiap beberapa detik; pindai yang terbaru.
- Cek `WHATSAPP_DISABLED` di `.env`: nilai `true` mematikan WhatsApp.
- Lihat log API untuk pesan `WhatsApp closed (code …)`. Setelah 8 percobaan sambung ulang, Prospex berhenti dan menampilkan galatnya di Kotak Keluar.

### Pesan disetujui tapi tidak terkirim

Periksa berurutan: (1) status harus "Terhubung" dan pengiriman tidak dijeda, (2) apakah sedang jam tenang, (3) batas per jam atau per hari sudah tercapai (lihat meter "Jam ini" dan "Hari ini"), (4) jeda acak antar pesan belum lewat. Tab **Antrean** menunjukkan urutannya, dan panel WhatsApp menampilkan jam tenang serta meter batas jam ini dan hari ini.

### Harus scan QR lagi setiap deploy

Sesi WhatsApp disimpan di `WA_AUTH_DIR`. Di produksi, direktori itu harus berada di volume persisten (`docker-compose.prod.yml` sudah memasang volume `wa_auth`).

### Reset database (development)

```bash
pnpm --filter @prospex/database exec prisma migrate reset   # menghapus data dan menerapkan ulang semua migrasi
```

---

## Shortcut Berguna

| Aksi | Cara |
|------|------|
| Campaign baru | `/campaigns/new` |
| Lihat semua leads | `/leads` |
| Swagger API docs | `http://localhost:3001/api/docs` |
| Database browser | `pnpm --filter @prospex/database db:studio` |
| Export semua leads | `GET http://localhost:3001/api/export/leads/csv` |

---

_Prospex — open-source AI GTM automation platform_
