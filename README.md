# OMP Swarm

Aynı OMP sohbetinden bir ekibe iş dağıtın. Terminal panosunda hangi ajanın çalıştığını, neyi beklediğini ve kimden yardım istediğini görün. İsterseniz aynı ortak akışı yerel tarayıcı panelinden izleyin.

[Pi Swarm](https://github.com/ersintarhan/pi-swarm/tree/89fa2fef54749a6f3c9308e994da0c42f27e2efe) uyarlamasıdır. OMP’nin kendi modellerini, oturumlarını ve Agent Hub’ını kullanır. Ayrı bir Pi kurulumu veya ikinci bir API anahtarı gerekmez.

## Çalıştırma

Hedef: **OMP 19.8.14**, geliştirme ve bağımlılık kurulumu için **Bun 1.5**. Depo dizininde:

```sh
bun install --frozen-lockfile
omp --no-extensions -e .
```

Başka bir proje üzerinde çalışmak için o dizinden `omp -e /tam/yol/omp-swarm` çalıştırın. Kalıcı yerel bağlantı isterseniz eklenti dizininde `omp plugin link .` kullanın ve OMP’yi yeniden açın. `--no-tools` eklentilerin yüklenmesini de durdurur. `/model` ile çalışan bir model seçin.

```text
/swarm Ödeme formunu sadeleştir. Arayüz ve API ayrı ilerlesin, çift tıklamayı test edin.
/swarm board
@ui Düğmenin yüklenirken devre dışı kaldığını da kontrol et.
```

Özel not göndermeden önce panoda ajanın adını kontrol edin. Örnekte isim `ui`. Ekipte olmayan bir isme yazdığınız `@isim mesaj` özel sayılmaz; OMP bunu normal girdi olarak işler.

| Komut | İşlev |
| --- | --- |
| `/swarm` | Görev satırını hazırlar, tek başına ajan başlatmaz. |
| `/swarm <görev>` | Ekibi başlatır veya mevcut ekibe yeni iş verir. |
| `/swarm board` | Etkin ya da son durdurulan ekibin panosunu gösterir. |
| `/swarm agents` | Ajanın görevini, mesajlarını ve araç kullanımını açar. OMP’nin `/agents` komutu değişmez. |
| `@isim mesaj` | Mevcut ajana ayrı bir özel tur gönderir. |
| `/swarm diff` | Geçerli Git ağacındaki değişiklikleri gösterir. Ekip gerektirmez. |
| `/swarm web` | Yalnızca bu bilgisayardan erişilebilen salt okunur paneli açar. |
| `/swarm web stop` | Ekip çalışmaya devam ederken web panelini kapatır. |
| `/swarm stop` | Ekip işlerini ve paneli kapatır. Geçmiş ve dosya değişiklikleri korunur. |

Panoda oklar veya `j/k` ile gezin, `Enter` ile ayrıntıya, `o` ile ajana geçin. `p` filtreler, `f` en yeni iletiyi izler, `z` büyütür, `Esc` geri döner. Grafik desteklenmiyorsa metin görünümü kullanılır.

## Dosyalar ve izinler

Varsayılan olarak ajanlar **aynı klasörde** çalışır. Farklı alanlar eşzamanlı ilerler; aynı dosya veya dizine yazacak işler sıraya girer. Belirsiz yazma kapsamı diğer yazanları bekler. Bu koordinasyon kuralı bir kabuk korumalı alanı değildir. `bash` ayrı bir yetkidir. Salt okunur roller yalnızca proje ve izinli beceri dosyalarını inceleyebilir. OMP’nin izin kararı aktarılamıyorsa araç çalıştırılmaz.

Ayrı kopya gerekiyorsa görevde hangi ajanın ayrı çalışacağını ve değişiklikleri kimin birleştireceğini belirtin. Git projelerinde worktree, diğerlerinde dosya kopyası kullanılır. Birleştirme, commit ve push kendiliğinden yapılmaz. Korunan kopyanın bildirilen yolunda `git status` ve `git diff` ile değişiklikleri inceleyin; Git dışındaysa dosyaları karşılaştırın. İzlenmeyen dosyalar ve yalnız o kopyadaki commit’ler de korunur.

## Rol ayarları

OMP profilinin ajan dizinindeki `swarm.json` üst sınırı belirler. Projedeki `.omp/swarm.json` bu sınırları daraltabilir. Örnek:

```json
{
  "maxWorkers": 3,
  "models": {
    "ui": { "tools": ["read", "edit"], "max": 1 },
    "review": { "tools": ["read", "grep"] }
  }
}
```

`ui-mobile` için önce tam ad, sonra `ui`, sonra `default` kullanılır. `model` bir `sağlayıcı/model` kimliği veya sıralı yedek listesidir. Belirtmezseniz koordinatörün modeli kullanılır. `spread` yükü sağlayıcılara dağıtır. `thinking`, `skills`, `tools`, `codemode` ve `max` rol başına ayarlanır. En fazla 12 işçi olabilir; duraklayan ve bekleyenler bu sayıya dahildir. Ayarlar yeni atamada tekrar okunur.

Her çalışan model kendi kotasını kullanır. İlk işçiyle hazır bekleyen `monitor`, iş bitmeden ekip yaklaşık üç dakika hareketsiz kaldığında çalışır. Ortak özet için görevde `narrator` adını açıkça belirtin: `/swarm Ödeme sayfasını incele, özet için @narrator kullan.` Görevde bu adı kullanmak koordinatöre gözlemciyi ekleme izni verir. Bu iki gözlemci de uyandığında model kullanır. Görev tamamlanınca ekip takip işleri için bekler. Kayıtlı oturumu açmak yarım kalan araçları otomatik çalıştırmaz.

## Gizlilik

Özel mesajlar ve yanıtları yerel ajan geçmişinde kalabilir; şifreli bir kanal değildir. Ajan geçmişini başka bir ajana kopyalamayı açıkça isterseniz özel konuşmalar da taşınabilir. Web paneline araç dökümleri, özel mesajlar ve ham hatalar gönderilmez. Ortak panoya kendi yazdığınız metin görünür; sır veya erişim anahtarı paylaşmayın.

Panel `127.0.0.1` üzerinde rastgele port ve özel bağlantıyla çalışır. Bağlantıyı bilen yerel uygulamalar paneli okuyabilir. Tarayıcıda duraklatmak yalnız görünümü dondurur. Paneli kapatmak için `/swarm web stop` kullanın. Kayıtlı ekiplerin `plan.json` ve `view.json` çıktıları ayrıdır; yalnızca o ekibin çıktı dizinindeki doğrulanmış PNG, JPEG veya WebP görüntüleri paylaşılabilir (dosya başına en çok 8 MiB, son 24 farklı görüntü).

## Lisans

Pi Swarm’dan uyarlanan kaynak ve görseller özgün [MIT lisansı](LICENSE) kapsamındadır.
