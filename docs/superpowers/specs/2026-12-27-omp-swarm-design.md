# omp-swarm — OMP için ortak ajan panosu

[Onaylanan etkileşimli görünüm](./2026-12-27-omp-swarm-preview.html) · [Pi Swarm 0.2.0 kaynak referansı](https://github.com/ersintarhan/pi-swarm/tree/89fa2fef54749a6f3c9308e994da0c42f27e2efe)

## Amaç

Tek bir OMP sohbetinden bir işi birden çok ajana dağıtmak, kimin neyi beklediğini görmek ve çalışan ekibe yön vermek. Kullanıcı Pi Swarm’ın arılı panosunu ve web görünümünü koruyan, OMP’nin kendi modelleri ve Agent Hub’ıyla çalışan bağımsız bir eklenti istiyor. Varsayılan çalışma alanı **ortak proje klasörü**. Pi kurulumu, ikinci bir kimlik bilgisi deposu, bulut servisi veya OMP çekirdeğinde değişiklik gerekmeyecek.

Önizleme örnek verili bir tasarım referansıdır. Üstteki görünüm seçici yalnızca taslağa aittir. Asıl ürün terminalde açılır; web sunucusu kendiliğinden başlamaz.

## Kullanım

| Girdi | Sonuç |
| --- | --- |
| `/swarm <görev>` | Ana sohbet koordinatör olur. Görevi böler, bağımsız işlere uygun sayıda ajan atar. Kullanıcıya ilk dağılımı ve panoyu nasıl açacağını söyler. |
| `/swarm board` | O anki veya durdurulmuş son ekibin panosunu açar. Tek başına `/swarm` görev girişi ister; hiçbir ajan başlatmaz. |
| `/swarm agents` | Bir ajanın görevini, araçlarını, mesajlarını ve yaptığı çağrıları gösterir. OMP’nin `/agents` komutunu değiştirmez. |
| `@ui <mesaj>` | Etkin ekipteki `ui` ajanına doğrudan iletir. Normal kullanıcı mesajları koordinatöre gider. |
| `/swarm diff` | Etkin bir ekip olmasa da mevcut Git çalışma alanındaki değişiklikleri salt okunur gösterir. |
| `/swarm web` / `/swarm web stop` | Yerel web panelini açar veya yalnızca o paneli kapatır. |
| `/swarm stop` | Etkileşimli oturumda onaydan sonra ekibi durdurur. Geçmiş ve dosya değişiklikleri korunur. |

Örnek: `/swarm Mobil ödeme formunu sadeleştir ve çift tıklamada iki kez ödeme alınmadığını doğrula.` Koordinatör API, arayüz ve test sorumluluklarını ayırabilir. `@test` bir seçici bekliyorsa panoda `@ui` ajanına sorar. Kullanıcı engelin hangi mesajdan çıktığını ve kimin çözebileceğini doğrudan görür. Örnekteki roller zorunlu kadro değildir.

## OMP ile görev paylaşımı

- **Eklenti:** TypeScript paketi `omp.extensions` üzerinden yüklenir. Sadece ana oturum komutları, panoyu ve sunucuyu yönetir. Ekip etkin değilken koordinasyon araçları ve rol talimatları modelin çalışma biçimini değiştirmez. OMP’nin `task` aracını veya yerleşik kısayollarını devralmaz.
- **Ajanlar:** Her üye için OMP SDK `createAgentSession` ile ayrı model bağlamı, çalışma dizini ve izinli araç listesi kullanılır. `ctx.startAgent` aracılığıyla Agent Hub’a kimlik, etkinlik, görünür mesajlar, kullanım ve iptal durumu aktarılır. Pano adı ile OMP’nin atadığı kimlik ayrı tutulur. Hub’dan gelen yönlendirme ve iptal aynı ajanı etkiler. Aynı görev ayrıca `task` ile ikinci kez başlatılmaz.
- **Yetkiler:** İşçi oturumunda eklenti yeniden keşfedilmez. Pano araçları sadece o role açıkça sağlanır. Bir araç, ana oturumun kısıtlamalarını veya onay gereksinimlerini aşacaksa çalıştırılmaz. İzin gereken bir çağrı iletilemiyorsa ajan engeli bildirir. OMP’nin `ctx.invokeTool` işlevi yalnızca aynı adlı yerleşik araca yönlendirebildiğinden Pi’nin genel `executeTool` çağrısının yerine kullanılamaz.
- **Uyumluluk koşulu:** Hedef OMP sürümünde kısıtlı araçlar, Hub yönlendirmesi, bekleyen ajanın yeniden çalışması ve iptal birlikte doğrulanmalıdır. Gereken API yoksa komut, ajan oluşturmadan uyumsuzluğu açıklar. Kayıtsız veya daha geniş yetkili bir ajanla devam etmez.

Pi Swarm’ın pano kuralları, ilerleme hesabı, arı çizimleri ve web varlıkları uyarlanır. Pi’ye bağlı TUI bileşenleri, oturum ve araç çağrıları OMP karşılıklarıyla değiştirilir. Alınan kaynak ve varlıklarla birlikte özgün MIT telif ve izin bildirimi korunur.

## Pano ve mesajlar

Tek doğruluk kaynağı, OMP oturumu ve konuşma dalına ait sıralı pano olaylarıdır. Terminal ve web bu kayıttan ayrı görünümler üretir. Ajanın **çalışma durumu** ile görevin **iş aşaması** farklıdır: ajan beklerken işi engellenmiş veya tamamlanmış olabilir. İlerleme yalnızca mevcut görevdeki gerçek işçileri sayar. Bir plan varsa her işçi tam bir kez, en fazla altı sonuç grubu içinde görünür.

- Koordinatör `swarm` ile planı, üyeleri, modelleri ve görev bitişini yönetir. Her açık `/swarm <görev>` için yeni ya da mevcut en az bir işçiye görev vermeden `finish` kabul edilmez. Koordinatör önce gerekli proje talimatlarını okuyabilir.
- `post_to_board` ile paylaşılan `@isim`, `@grup` ve `@all` çağrıları her alıcıya bir kez ulaşır. Kod, alıntı ve e-posta içindeki metinler bildirim değildir. `read_board` kendi mesajlarını ve zaten teslim edilenleri yinelemez; son mesajlara atlamak okunmamış bir çağrıyı kaybettirmez.
- Çalışan ajana ortak mesajlar araç adımları arasında iletilir. Özel kullanıcı mesajı ayrı bir turda işlenir. Özel mesaj, yanıtı ve ham hata metni otomatik olarak panoya, web’e veya görev sonucuna aktarılmaz. Özel konuşma yerel ajan geçmişinde tutulabilir; şifreli bir kanal değildir. Geçmiş ancak açıkça istendiğinde başka ajana kopyalanır.
- `swarm_wait` çalışma turunu bitirir; model durum sorgulamak için tekrar çağrılmaz. Bir işçi son paylaşımında aynı anda aşama özetini kaydedip beklemeye geçebilir. Bu sırada gelen mesaj bir sonraki turu başlatır.

## Roller, modeller ve uzun işler

İlk işçiyle birlikte `monitor` hazır bekler. Bitmemiş ekipte çalışan kimse yokken yaklaşık üç dakika ilerleme olmazsa bir kez değerlendirme yapar. Yeni ilerleme olmadan aynı uyarı için tekrar çalışmaz. Yalnızca kullanıcı isterse eklenen `narrator`, son ortak mesaj numarasına bağlı kısa bir özet yayımlar. Eski kalan özet gösterilmez. Bu iki rol proje dosyalarına erişmez, işçi sayısına girmez ve çalıştıklarında model kotası kullanır.

Varsayılan model koordinatörün modelidir. OMP profilinin ajan dizinindeki `swarm.json` ve proje `.omp/swarm.json` içindeki rol ayarları yeni atamada okunur. En uzun eşleşen rol adı veya tireli önek kazanır. Proje, izin verilen modelleri ve araçları genişletemez. `maxWorkers` en fazla 12 gerçek işçidir; bekleyen ve duraklayanlar sayılır. Rol sınırları toplu atama başlamadan denetlenir. Rol bazlı düşünme düzeyi, beceriler, araçlar, model sırası ve sağlayıcıya göre yük dağıtımı korunur.

Geçici sağlayıcı hatasında OMP’nin yeniden deneme politikasını ikinci bir döngüyle çoğaltma. Hız sınırında aynı sağlayıcıyı kullanan işçileri kademeli sürdür. Kota bitince yapılandırılmış uygun yedeğe geç; yedek yoksa yalnızca o işçiyi duraklat. Koordinatörün modelini otomatik değiştirme. Kullanıcı yerel ayrıntıda hatayı, pano ise güvenli bir açıklamayı görür.

İşçi `checkpoint` ile biten aşamanın adını ve gerekli bilgilerini saklar. Önceki büyük araç yanıtları modelin sonraki bağlamında kısaltılır, ayrıntı görünümünden silinmez. OMP bağlam sıkıştırması ile kontrol noktaları birbirinin yerine geçmez. Bağlam taşarsa sıkıştırma sonrası tek tekrar yapılır; yeniden taşarsa görev devri istenir. Rol bazlı toplu araç çalıştırma yalnızca aynı araç ve dizin sınırları korunabiliyorsa kullanılabilir; salt okunur bir role genel kabuk veya sınırsız `eval` açılmaz.

## Dosyalar ve görev sonu

Koordinatör her yazma görevine dosya veya dizin sahipliği verir. Ortak klasörde bağımsız alanlar paralel ilerler; örtüşen ya da kapsamı belirsiz yazma işleri sıraya girer. Bu bir iş dağıtım kuralıdır, kabuk için güvenlik sınırı değildir. Salt okunur ajanlar yalnızca proje ve izinli beceri dosyalarını inceler. Test çalıştırmak için gereken kabuk ayrı bir yetkidir.

İstendiğinde Git worktree veya Git dışı projede ayrı dosya kopyası açılır. Başlangıçta mevcut yerel değişiklikler korunur. Koordinatör kimin birleştireceğini belirtir. Durdurma ve ajan kaldırma yalnızca eklentiye ait, temiz ve çalışması sona ermiş kopyaları temizler. Değişiklik, izlenmeyen dosya veya kaybolabilecek commit varsa kopyayı tutar ve yolunu bildirir. Kendiliğinden commit veya push yapılmaz.

`finish` çalışan işçi varken veya sonuç beklenirken yeni bir iş geldiyse eski sonuçla görevi kapatmaz. Doğrulama kanıtını koordinatör değerlendirir. Başarılı bitiş tek bir sonuç kaydı bırakır ve ekibi takip işleri için bekletir. Sıradan bir soru tamamlanan işi yeniden açmaz. `/swarm stop` ise yalnızca bu ekibin işlemlerini, dinleyicilerini ve sunucusunu kapatır. Dal değişince veya oturum açılınca geçerli dalın olayları okunur; yarım kalan araçlar ve model çağrıları otomatik tekrarlanmaz.

## Görünümler

**Terminal:** Editör çevresinde tek satır durum, tam ekran panoda hedef, engeller, ekip, ortak mesaj akışı ve seçili mesaj. Koordinatör altın taçlı; çalışan arıların kanatları hareketli, bekleyenler sabit. Grafik desteği yoksa metin ve durum simgeleri kullanılır. Dar ekranda odaktaki panel önceliklidir. Oklar ve `j/k` seçer, `Enter` ayrıntıyı açar, `o` ajanı gösterir, `p` filtreler, `f` son mesajı izler, `z` büyütür, `Esc` geri döner. OMP’de başka bir işlevi olan `Alt+S` değiştirilmez. Türkçe görevde başlık, atamalar ve mesajlar Türkçe olur.

**Git diff:** Hazırlanmış, hazırlanmamış ve izlenmeyen dosyalar ayrı gösterilir. Satır numaraları ve ekleme/silme renkleri korunur. Görünüm çalışma ağacına aittir; değişikliklerin ajanlara ait olduğu varsayılmaz. Git indeksi değiştirilmez.

**Web:** Yalnızca `127.0.0.1` üzerinde rastgele port ve tahmin edilemez bağlantı. Salt okunur sayfa SSE ile güncellenir. Görev kartları, engeller, son 80 ortak mesaj, bu mesajlardan hesaplanan iletişim ağı, arama, üye filtreleri ve ekran görüntüleri bulunur. Paneli duraklatmak ajanları durdurmaz. Araç dökümleri, özel konuşmalar, ham hatalar ve yerel dosya yolları gönderilmez. Herkese açık gönderilere yazılan hassas bilgiler otomatik olarak güvenli hâle gelmez.

Kayıtlı oturumların `plan.json` ve `view.json` çıktıları oturum ve ekip bazında ayrılır. Ekran görüntüleri yalnızca o dizinde doğrulanmış PNG, JPEG veya WebP dosyalarıdır; en fazla 8 MiB ve son 24 farklı görüntü. Tarayıcı yalnızca opak görüntü kimliği görür. Aynı oturumda panel tekrar kullanılır; eklenti yenilenirse aynı bağlantıyla yeniden açılmaya çalışılır. Dal veya oturum değişiminde önceki bağlantı geçersiz olur.

## Kabul ölçütleri

1. Eklenti bağımsız yüklenir. Normal sohbette Swarm başlatılmaz, yerleşik OMP araçları ve kısayolları değişmez.
2. İki işçinin bağımsız çalışması, örtüşen görevlerin sıraya girmesi, engelin tek bildirimle çözülmesi ve Hub’dan iptal gerçek OMP oturumunda gözlenir.
3. Grupta iki kez etiketlenen üye, beklemeye geçerken gelen mesaj ve okunmamış çağrı senaryolarında bildirim kaybı veya çift teslim olmaz. Özel mesajlar web verisinde yer almaz.
4. Sağlayıcı hatası, kota, yedek model, kontrol noktası ve sıkıştırma senaryoları denetlenir. Yeniden açılan oturum kendiliğinden model çağırmaz.
5. Geçici Git projelerinde yerel değişiklikler kaybolmaz, diff indekse yazmaz, durdurma ilgisiz işleri iptal etmez. Yetkisiz araç çağrısı kapalı kalır.
6. Gerçek terminalde geniş/dar görünüm ve grafiksiz kullanım; tarayıcıda masaüstü/mobil yerleşim, filtreler, canlı güncelleme, bağlantının kapanması ve görüntü erişim sınırları doğrulanır. Örnek verili önizleme bu kontrollerin yerine geçmez.
