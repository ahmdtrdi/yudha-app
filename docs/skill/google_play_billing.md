# Google Play Billing untuk YUDHA Android

Ruang lingkup rilis ini adalah top-up Y-Coin dan YUDHA Pro. Harga awal mengikuti katalog ekonomi dan PRD §0.6, §6.3, dan §6.4. Play Store mengirim harga lokal ke aplikasi. Pro berlaku hingga tanggal kedaluwarsa yang diberikan Google untuk setiap periode bulanan. Paket Max dan tiket Interview memiliki hak akses tersendiri dan belum masuk dalam build ini.

| Produk | Product ID | Opsi pembelian atau base plan | Harga awal Indonesia |
| --- | --- | --- | --- |
| 500 Y-Coin | `ycoin_500` | `buy` | Rp9.000 |
| 1.200 Y-Coin | `ycoin_1200` | `buy` | Rp19.000 |
| 2.800 Y-Coin | `ycoin_2800` | `buy` | Rp39.000 |
| 6.800 Y-Coin | `ycoin_6800` | `buy` | Rp89.000 |
| YUDHA Pro | `yudha_pro_monthly` | `monthly` | Rp39.000/bulan |

## 1. Siapkan backend pengujian

1. Terapkan migrasi `infra/supabase/migrations/20261125000000_google_play_billing.sql` pada database staging yang sudah mengikuti migrasi sebelumnya. Deploy `apps/backend-api` ke HTTPS yang dapat dijangkau ponsel. Build Android memakai URL API dan Supabase staging yang sama.
2. Aktifkan **Google Play Android Developer API** di Google Cloud. Beri service account backend akses ke aplikasi YUDHA di Play Console melalui **Users and permissions**, termasuk **View financial data, orders, and cancellation survey responses** dan **Manage orders and subscriptions**. Sediakan Application Default Credentials di server. Bila memakai file kredensial, arahkan `GOOGLE_APPLICATION_CREDENTIALS` ke file rahasia tersebut. File Flutter hanya memuat konfigurasi publik.
3. Pada server staging, set `GOOGLE_PLAY_BILLING_MODE=test` dan `GOOGLE_PLAY_TEST_USER_IDS` ke UUID akun Supabase penguji, dipisahkan koma. UUID berasal dari **Authentication → Users**. Email Google penguji akan didaftarkan secara terpisah di Play Console. Mode bawaan `off` mempertahankan pilot, dan mode `test` hanya memberi saldo atau Pro untuk tanda terima pengujian Google.
4. Di Google Cloud buat topik Pub/Sub, lalu beri `google-play-developer-notifications@system.gserviceaccount.com` peran **Pub/Sub Publisher** untuk topik tersebut. Buat push subscription berautentikasi menuju `https://<api-staging>/billing/google-play/notifications`. Gunakan service account push milik tim, beri Pub/Sub service agent hak membuat token OIDC jika diperlukan. Isi `GOOGLE_PLAY_PUSH_EMAIL` dengan email service account push dan `GOOGLE_PLAY_PUSH_AUDIENCE` dengan nilai audience yang sama persis dengan konfigurasi push. Di **Play Console → Monetize with Play → Monetization setup**, masukkan nama lengkap topik, pilih notifikasi untuk langganan dan pembelian satu kali, lalu kirim **Send test notification**. Endpoint mengembalikan HTTP 204 untuk notifikasi uji yang terautentikasi. Backend juga memeriksa ulang bukti transaksi secara berkala.

[Google Play Developer API](https://developers.google.com/android-publisher/getting_started) · [Notifikasi Google Play](https://developer.android.com/google/play/billing/getting-ready) · [Autentikasi Pub/Sub](https://cloud.google.com/pubsub/docs/authenticate-push-subscriptions)

## 2. Upload AAB ke Internal testing

1. Gunakan upload keystore YUDHA yang sidik jari sertifikatnya cocok dengan **App integrity → App signing → Upload key certificate**. `apps/mobile/android/key.properties` memuat `storeFile`, `storePassword`, `keyAlias`, dan `keyPassword`. Gradle membaca file ini untuk menandatangani release. Simpan keystore dan sandi di luar Git.
2. Dari `apps/mobile`, pastikan `.env` memuat `YUDHA_API_BASE_URL`, `YUDHA_GAME_BASE_URL`, `SUPABASE_URL`, dan `SUPABASE_PUBLISHABLE_KEY` milik staging. Jalankan:

```powershell
flutter pub get
flutter build appbundle --release --dart-define-from-file=.env --dart-define=YUDHA_GOOGLE_PLAY_BILLING=true
```

   Build ini menggunakan package `com.yudha.app.yudha_mobile` dan version code `7`. Jika angka tersebut sudah dipakai, tambahkan `--build-number=N` dengan N lebih tinggi daripada nomor tertinggi di App bundle explorer. Ambil hasil build terbaru di `build/app/outputs/bundle/release/app-release.aab`. Periksa tanda tangan dengan `keytool -printcert -jarfile build/app/outputs/bundle/release/app-release.aab` dan cocokkan sertifikat upload.
3. Buka **Test and release → Testing → Internal testing → Create new release**, unggah AAB, tinjau ringkasan dan rollout ke track internal. Tambahkan email Google penguji di tab **Testers**. Salin tautan opt-in.
4. Di pengaturan akun developer buka **Settings → License testing**, tambahkan email Google yang sama. Penguji membuka tautan opt-in dan menginstal YUDHA melalui Play Store menggunakan akun tersebut. Saat checkout, pastikan layar Google menampilkan alat pembayaran uji seperti **Test card, always approves**. Hentikan pengujian bila yang ditampilkan adalah metode pembayaran pribadi.

[Internal testing](https://support.google.com/googleplay/android-developer/answer/9845334) · [License testing](https://developer.android.com/google/play/billing/test)

## 3. Buat produk, aktifkan, dan uji

1. Di **Monetize with Play → Products → One-time products**, buat `ycoin_500` terlebih dahulu. Isi nama **500 Y-Coin**, deskripsi, dan purchase option bertipe **Buy** dengan ID `buy`. Set Indonesia dan harga Rp9.000, simpan, lalu aktifkan opsi pembelian. Ulangi untuk tiga paket lain pada tabel. Jumlah di tabel sudah mencakup bonus paket.
2. Di **Products → Subscriptions**, buat `yudha_pro_monthly`. Tambahkan base plan ID `monthly`, pilih **Auto-renewing → Monthly**, set Indonesia Rp39.000, aktifkan base plan. Build ini memakai harga dasar bulanan. Pengguna bisa membatalkan perpanjangan di menu langganan Play Store.
3. Di aplikasi, masuk dengan akun YUDHA penguji, buka **Top up Y-Coin** atau **YUDHA Pro** dan ketuk **Sinkronkan pembelian**. Jika produk belum tampil, periksa kecocokan ID dan status aktif, negara akun Play, keikutsertaan track, akun Google di perangkat, UUID staging, serta waktu propagasi katalog.
4. Catat saldo awal. Beli 500 koin dua kali dengan transaksi berbeda dan cek kenaikan total 1.000. Buka ulang aplikasi dan ketuk **Sinkronkan pembelian** untuk memastikan saldo tetap sama. Uji kartu ditolak dan pembayaran tertunda. Keduanya harus menahan pemberian koin sampai Google melaporkan pembayaran berhasil.
5. Beli Pro. Periksa status Pro, energi tanpa batas, pilihan satu skin, dan tidak adanya bonus koin otomatis. Uji perpanjangan, pembatalan selama periode berbayar, serta penghentian akses setelah kedaluwarsa atau pencabutan. Instal ulang lalu masuk memakai akun YUDHA yang sama untuk memulihkan status. Akun YUDHA lain tidak boleh memperoleh transaksi tersebut.
6. Buat refund uji melalui **Order management**, pilih pencabutan akses bila menguji revocation. Cek perubahan saldo/status sesudah notifikasi. Untuk koin yang sudah dibelanjakan, implementasi mencatat kekurangan pada `google_play_receipts.unrecovered_coins` agar dapat direkonsiliasi tanpa membuat saldo negatif.

Perubahan harga untuk Product ID dan opsi yang sama akan muncul setelah Google memperbarui katalognya. Untuk pelanggan Pro yang sudah berlangganan, periksa juga pengaturan kelompok harga lama di Play Console.

[Produk satu kali](https://support.google.com/googleplay/android-developer/answer/1153481) · [Langganan dan base plan](https://support.google.com/googleplay/android-developer/answer/140504) · [Skenario pengujian](https://developer.android.com/google/play/billing/test)

## Sebelum rilis komersial

PRD §1.4 menetapkan uji ujung ke ujung dan persetujuan rilis. Gunakan backend serta database terpisah untuk produksi. `GOOGLE_PLAY_BILLING_MODE=live` menerima tanda terima uang sungguhan. Verifikasi notifikasi, refund, pemulihan, dan pencatatan saldo terlebih dahulu. Jika satu topik Play melayani staging dan produksi, buat satu push subscription per lingkungan. Setiap server menyaring tanda terima berdasarkan lingkungan.

Angka 60 Y-Coin per hari untuk Solo Pro adalah konfigurasi awal pengujian, dibandingkan 30 untuk Free. Tetapkan angka final pada `yCoin.playProSoloDailyCap` dalam kebijakan ekonomi aktif sebelum menagih pelanggan. Kenaikan batas berlaku pada Solo, yang saat ini menerapkan batas penghasilan. Penjualan Max, tiket Interview, dan migrasi akses Interview komersial mengikuti ketentuan terpisah pada PRD.
