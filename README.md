# Naber — iOS / Android MVP

Naber, telefon numarası ve e-posta olmadan, kullanıcı adı ve parola ile çalışan bir mesajlaşma MVP'sidir. Mobil istemci Expo / React Native, sunucu Node.js / Express / WebSocket ve PostgreSQL kullanır.

## Bu pakette bulunanlar

- Kullanıcı adı ve parola ile hesap oluşturma / giriş
- Argon2id parola özeti
- Rastgele kurtarma anahtarıyla hesap ve şifreleme anahtarı kurtarma
- Mesaj içeriğinin istemcide libsodium sealed-box ile şifrelenmesi
- WebSocket ile çevrimiçi mesaj bildirimi
- Çevrimdışı mesajların PostgreSQL'de bekletilmesi ve alıcı teslim onayı verene kadar saklanması
- Sohbet geçmişinin cihazda şifreli saklanması
- Oturum ve özel anahtarın iOS Keychain / Android Keystore kullanan SecureStore'da saklanması
- Kullanıcı profili paylaşım bağlantısı ve `naber://` deep link desteği

## 1. Sunucuyu Railway'e kurma

1. ZIP'i açıp içindeki `naber_work` klasörünün içeriğini GitHub deposuna yükleyin.
2. Railway'de bu depodan bir servis oluşturun.
3. Servisin **Root Directory** alanını `/server` olarak ayarlayın.
4. Aynı Railway projesine PostgreSQL veritabanı ekleyin.
5. API servisinin `DATABASE_URL` değişkenini Railway PostgreSQL servisinin `DATABASE_URL` referansına bağlayın.
6. `PGSSL=enable` ve `NODE_ENV=production` değişkenlerini ekleyin.
7. Deploy tamamlandığında `https://SUNUCU-ADRESI/api/health` adresini açın. `ok: true` ve `database: connected` görülmelidir.

Sunucu değişkenleri için `server/.env.example` dosyasını referans alın. Uygulama açılışta tabloları otomatik oluşturur.

## 2. Mobil uygulama yapılandırması

`mobile/.env.example` dosyasını `.env` adıyla kopyalayın ve iki değişkeni gerçek Railway adresiyle doldurun:

- `EXPO_PUBLIC_API_URL`: `/api` eklenmemiş sunucu adresi; ör. `https://naber-messenger-production-1bf435c7.up.railway.app`
- `EXPO_PUBLIC_APP_LINK_BASE`: profil bağlantılarının kullanılacağı aynı HTTPS adresi

Ardından `mobile` klasöründe:

```bash
npm install
npx expo start
```

Expo Go ile geliştirme testi yapılabilir. iOS ve Android mağaza sürümleri için EAS Build, Apple/Google geliştirici hesapları, imzalama ve mağaza kayıtları ayrıca gerekir.

## 3. İlk kullanım

1. Uygulamayı açıp kullanıcı adı ve en az 12 karakterli parola ile hesap oluşturun.
2. Ekranda bir kez gösterilen kurtarma anahtarını güvenli ve çevrimdışı bir yerde saklayın. Bu anahtar olmadan yeni cihazda özel şifreleme anahtarı kurtarılamaz.
3. İkinci bir kullanıcı hesabı oluşturun.
4. Kullanıcı adını aratıp sohbet açın ve iki yönde mesaj gönderin.
5. Alıcı çevrimdışıyken mesaj gönderip tekrar çevrimiçi olduğunda teslim edildiğini kontrol edin.

## Önemli sınırlar

- Sohbet geçmişi bu MVP'de yalnızca cihazda saklanır; cihazlar arasında geçmiş senkronizasyonu yoktur.
- Push bildirimleri, sesli/görüntülü arama, dosya gönderimi, çoklu cihaz, engelleme/şikâyet ve otomatik anahtar rotasyonu dahil değildir.
- HTTPS profil bağlantısı web sayfası açar ve uygulamaya geçiş bağlantısı sunar. iOS Universal Links / Android App Links otomatik açılışı için alan adı doğrulaması ve mağaza imzalı uygulama yapılandırması gerekir.
- Şifreleme akışı bağımsız kriptografik denetimden geçmemiştir. Bu nedenle bu paket, hassas/kurumsal iletişim için güvenlik denetimi tamamlanmış bir ürün olarak değerlendirilmemelidir.

## Test durumu

Kaynak paketin ZIP bütünlüğü ve sunucu JavaScript sözdizimi kontrol edilmiştir. Bu çalışma ortamında npm paket indirmeleri zaman aşımına uğradığından Expo bağımlılıkları kurulup iOS/Android derlemesi alınamamış; PostgreSQL'e bağlanılarak gerçek iki hesaplı mesajlaşma testi yapılamamıştır. Bu testler tamamlanmadan uygulamanın üretimde çalıştığı veya mağazaya hazır olduğu iddia edilmez.
