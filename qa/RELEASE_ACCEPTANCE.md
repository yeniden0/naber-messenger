# Naber — build 4 saha testi sonrası yayın kontrol listesi

## Kaynak kodunda hazır

- Hesap oluşturma düğmesinin klavye odağında çalışması, ayrı sohbet ekranı ve geri gezinme.
- Klavyenin mesaj yazma alanını kapatmaması.
- Kimlik doğrulamalı şifreli medya indirme; medya önizlemesinde anahtar/iç veri gösterilmemesi.
- Fotoğraf, video, belge, ses; standart/HD gönderim kalitesi. Normal fotoğraf 25 MiB, video 100 MiB.
- Özel sohbette belge olarak orijinal fotoğraf/video/dosya en fazla 2 GiB.
  Eski <=100 MiB belge akışı uyumlu; büyük belgeler 4 MiB'lık 512 parçaya kadar ayrı şifrelenir.
  Alıcı sadece her parça doğrulandıktan sonra tamamlanmış dosyayı açabilir.
  Büyük dosya için alıcı güncel uygulamaya veya disk yazmayı destekleyen güncel web tarayıcısına ihtiyaç duyar.
- Grup/konu kurucusuna sonradan üye ekleme ve çıkarma, onaylı sohbet silme.
- Konum: yalnızca kullanıcı onayıyla anlık konum, arka plan takibi yok.
- Keşfet: ayrı üç sütunlu fotoğraf/video akışı, arama, paylaşan profil, beğeni, yorum, Hityap ve paylaşım bağlantısı. Keşfet içeriği herkese açık olduğundan özel mesajdan ayrı ve yayınlamadan önce uyarı var.

## Yerel doğrulama

- `node --test`: 18 sözleşme/geometri/kaynak kontrolü.
- `node qa/isolated-smoke.mjs`: 9 gerçek HTTP + geçici veritabanı + sahte S3 senaryosu.
  Fotoğraf/video/ses/belge şifreli bayt aktarımı; yetkisiz kullanıcı reddi; konum mesajı;
  grup ve konu yönetimi; Keşfet arama ve seçme; yaklaşık 8 MiB parçalı aktarım,
  tahrif/sıra/tekrar/eksik parça testleri ve 2 GiB sınır bilgisi.
  **Tam 2 GiB aktarım, gerçek S3, codec oynatma ve fiziksel cihaz testi yapılmadı.**
- Mobil TypeScript ve iOS/Android JavaScript export başarılı. Bunlar native imzalı IPA/APK değildir.

## Yayın öncesinde

1. Üretim hizmetinin mevcut dalı/commit'i, staged kaynak değişiklikleri ve geri dönüş noktası kontrol edilmeli.
   Staged değişiklikler doğrudan uygulanmamalı; mevcut kullanıcılar, veri, Apple anahtarları ve build 4 korunmalı.
2. İzole bir test sunucusu (ayrı DB ve bucket) ile gerçek S3 TLS, nesne URL'leri, yetki, parça yükleme/indirme ve silme testleri yapılmalı.
   Kaynak/servis değişikliği veya ücret gerekecekse önce kapsam ve maliyet doğrulanmalı.
3. Aynı app kimliği ile yeni imzalı dahili TestFlight ve Android dahili paket hazırlanmalı;
   yeni native konum ve video thumbnail bağımlılıkları nedeniyle yeni native build gerekir (OTA yeterli değil).
   Yeni runtime sürümü eski build 4'ten ayrıdır. Üretim API'si henüz eski kodda ise yeni istemciyi ona bağlayarak yeni özellikleri doğrulanmış saymayın.
4. İki gerçek cihaz/hesapla yeniden kayıt, geri gezinme, klavye, çift yön medya, video/voice codec,
   anlık konum izin reddi/verilmesi, grup üye yönetimi ve Keşfet görüntüleme.
5. 2 GiB transferi gerçek cihazlarda Wi-Fi/bağlantı kesilmesi/disk yetersizliği/iptal,
   disk-bellek ve ağ kullanımı gözlemiyle sınayın. Devre dışı eski istemciler için güncelleme uyarısı.
6. Ancak başarılı dahili test ve planlı geri dönüş hazırlığı sonrasında üretim sürümü.
   Kalıcı sunucu arşivi/teslim sonrası silme, çevrimdışı teslim ve Keşfet saklama politikası ayrı tasarım kararıdır.
