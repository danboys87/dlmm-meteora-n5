# DLMM Meteora N5

Bot DLMM Meteora strategi **N5 (Sol Warlock)**, selaras aturan yang divalidasi di
Space `dlmm-meteora`. **Default dry-run/paper**: tanpa wallet, tanpa transaksi.
Live hanya berjalan bila `LIVE_TRADING=true` **dan** `WALLET_PRIVATE_KEY` diisi
sendiri oleh pemilik wallet sebagai sealed variable di Railway.

> Peringatan: jalur live belum teruji transaksi nyata. Selesaikan dulu validasi
> paper, lalu uji live modal kecil (mis. 50–100 USD) satu siklus penuh sebelum
> menaikkan modal. Repo ini publik — jangan pernah commit private key/token.

## Aturan strategi N5

- Satu posisi dalam satu waktu. Modal default **100 USD** (`CAPITAL_USD`),
  ukuran posisi dibatasi maks **5% TVL pool**.
- Bentuk posisi: **50% Spot + 50% Bid-Ask**, satu sisi ke bawah sekitar **-50%**
  dari entry (buffer atas 5 bin).
- **Reshape** tiap active bin turun **5 bin** dari entry/reshape terakhir, fee
  di-compound ke modal, **maks 3x reshape** (`MAX_RESHAPES`); sesudah itu range
  dibiarkan sampai exit rule lain kena. Di live, reshape =
  close posisi lama lalu buka baru di range bergeser (hasil close, termasuk fee,
  kembali ke wallet sebelum open ulang).
- Exit: **TP +20%** PnL, **emergency stop -20%** dari harga entry,
  **maks hold 12 jam**, **out-of-range atas 1 jam** berturut-turut.
- **Cooldown emergency**: pair/pool yang kena emergency stop tidak dibuka
  lagi selama **48 jam** (2x24 jam, `EMERGENCY_COOLDOWN_HOURS`), dihitung
  dari riwayat close; pool lain dengan pair sama ikut terblokir. Screener
  menandai pool yang sedang cooldown di dashboard.
- Screener tiap **5 menit** saat tidak ada posisi; management posisi tiap **1 menit** (screener off selama ada posisi, maks 1 posisi).

### Filter screener (semua harus lolos, fail-closed)

| Filter | Aturan |
|---|---|
| Quote | SOL |
| Fee/TVL 30m | >= ambang aktif, preset **0.3 / 0.5 / 1** (default env **1**, bisa diganti dari dashboard) |
| Pump 1 jam | <= +15% |
| Pump 24 jam | <= +50% |
| Umur pool | >= 24 jam |
| TVL | >= $10.000 |
| Bin step | 100–400 |
| Volume 1j vs 24j | <= 50% |
| RugCheck | mint & freeze authority revoked, tanpa risiko `danger`, skor < 50 |
| Top-10 holder | <= 30% (di luar LP/pool) |
| Dev/creator | <= 10% |

Pool yang lolos semua filter diurutkan dari Fee/TVL 30m tertinggi; peringkat
teratas yang dibuka. Pengaman tambahan: kill switch (`KILL_SWITCH=true` atau
file `STOP` di `DATA_DIR`) menghentikan pembukaan posisi baru, dan
`DAILY_LOSS_LIMIT_USD` (default 20) menghentikan entry baru setelah rugi
harian mencapai batas. Swap Jupiter dibatasi `SLIPPAGE_BPS` dan
`MAX_PRICE_IMPACT_PCT`.

PnL paper adalah estimasi: fee terkumpul (pangsa modal/TVL dari fee pool saat
dalam range) dikurangi kerugian nilai token. Belum termasuk gas, rent,
slippage, dan biaya swap seperti live.

## Menjalankan lokal (dry-run)

```bash
npm install
npm test
DATA_DIR=./data node index.js
```

Dashboard di `http://localhost:3000` (port dari `PORT`) menampilkan mode,
modal/ekuitas, ambang Fee/TVL aktif, posisi terbuka, dan hasil siklus
terakhir; status JSON ada di `/api/status`.

### Mengganti ambang Fee/TVL dari dashboard

Seperti di Space, ambang Fee/TVL 30m bisa diganti dari dashboard dengan
tombol preset **0,3% / 0,5% / 1%**:

- Pilihan tersimpan persisten di `DATA_DIR/settings.json`, bertahan melewati
  restart/redeploy (selama `DATA_DIR` menunjuk volume), dan **mengoverride**
  `FEE_TVL_30M_PCT` setelah dipilih. Bila belum pernah dipilih, yang dipakai
  nilai env/default 1.
- Perubahan berlaku mulai **siklus screener/auto-open berikutnya** tanpa
  restart. Posisi yang sedang terbuka tidak diubah.
- Keamanan: perubahan hanya diizinkan bila `DASHBOARD_PASSWORD` terisi.
  Dashboard lalu meminta login Basic Auth (user `admin`, password tersebut)
  dan form dilindungi token CSRF. Bila password kosong, dashboard hanya
  bisa dibaca dan endpoint perubahan menolak dengan 403 — tidak ada endpoint
  tulis tanpa autentikasi.

## Deploy ke Railway

1. Di Railway: **New Project → Deploy from GitHub repo** → pilih repo ini.
   Start command sudah diatur di `railway.toml` (`node index.js`).
2. Tambahkan **Volume** ke service dan mount ke `/data`, lalu set
   `DATA_DIR=/data` agar state posisi persisten melewati restart/redeploy.
   Jalankan **satu replica** saja.
3. Isi Variables (lihat `.env.example`). Minimal untuk dry-run:

   | Variable | Nilai |
   |---|---|
   | `LIVE_TRADING` | `false` |
   | `CAPITAL_USD` | `100` |
   | `FEE_TVL_30M_PCT` | `1` (atau `0.3` / `0.5`; nilai awal sebelum diganti dari dashboard) |
   | `DATA_DIR` | `/data` |
   | `DASHBOARD_PASSWORD` | password pilihanmu (**wajib bila ingin mengganti Fee/TVL dari dashboard**) |

4. Opsional: `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` untuk notifikasi
   open/reshape/close/error, dan `SOLANA_RPC_URL` memakai RPC berbayar yang
   andal (default publik mainnet-beta sering rate-limit).

### Beralih ke live (keputusan & tanggung jawab pemilik wallet)

1. Siapkan **wallet khusus bot** (jangan wallet utama), isi **SOL saja**:
   nilai posisi dalam SOL + cadangan `RESERVE_SOL` (default 0.15 SOL untuk
   gas/rent). USDC tidak dipakai live; target USD dikonversi ke SOL saat entry.
2. Set sealed variable `WALLET_PRIVATE_KEY` (base58 secret key atau JSON
   array) dan `LIVE_TRADING=true`. Private key tidak pernah ditulis ke repo,
   log, atau chat.
3. Setelah restart dengan posisi live terbuka, bot merekonsiliasi posisi di
   state dengan on-chain; bila tidak ditemukan, bot berhenti dan memberi
   peringatan (tidak membuka posisi baru di atas posisi yang tidak jelas).
4. Bila bot mati di tengah posisi, tutup manual lewat Meteora dengan wallet
   yang sama.

## Struktur

```
index.js            entry point
src/config.js       konfigurasi env + guard live
src/strategy.js     logika murni N5 (filter, sizing, reshape, exit, PnL)
src/clients.js      Meteora datapi, RugCheck, pump, harga SOL
src/bot.js          screener 5 menit + management 1 menit, dashboard, notifikasi Telegram
src/live.js         eksekutor live (DLMM SDK + Jupiter), hanya bila live
src/state.js        state JSON persisten di DATA_DIR
src/settings.js     ambang Fee/TVL pilihan dashboard (DATA_DIR/settings.json)
test/               tes logika inti (node --test)
```
