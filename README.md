# CINEMORE megrendelőlap

Webes kitöltő a `CINE001` formátumú CINEMORE megrendelőlaphoz (Médiaértékesítő: CINEXT Kft., Megrendelő: AD MAX Hungary Kft.).

Elérés: https://cinemore-megrendelo.netlify.app (tervezett saját domain: https://cinemore.domapp.link)

## Mit tud

- **Kitöltés élő előnézettel.** Az A4-es előnézet a Word-sablon másolata. Az üres mezők a sablonhoz hasonlóan sárgán jelennek meg.
- **Mentés egyedi, hézagmentes azonosítóval.** Az azonosítót (`CINE001`, `CINE002`, …) csak a szerver osztja ki, mentéskor. Két egyidejű mentés nem kaphatja ugyanazt a számot, és egy sikertelen mentés nem hagy lyukat a sorban.
- **Letöltés:** Word (`.docx`, az eredeti sablon kitöltve) és Nyomtatás / PDF.
- **Mentett megrendelések:** keresés, állapotszűrő, CSV-export (Excelhez), megnyitás, javítás.
- **Sztornó törlés helyett.** Mentett lapot nem lehet törölni. A hibás lapot sztornózni lehet: a sorszáma megmarad, a lap „SZTORNÓ” jelölést kap, és vissza is állítható.
- **Kezdő sorszám.** Ha korábban már kézzel adtatok ki azonosítókat, az első mentés előtt megadható az utolsó kiadott szám. Onnan folytatódik a számozás.

## Hogyan garantált az egyediség és a folyamatosság

`supabase/migrations/20261210150000_cinemore_orders.sql`:

- `cm_orders.order_no` elsődleges kulcs, a `order_code` (`CINE` + legalább 3 jegyű sorszám) `UNIQUE`.
- A sorszámot a `cm_create` függvény a `cm_counters` egyetlen sorának `UPDATE … RETURNING` utasításával kéri. Ez sorzárat tesz, így a párhuzamos mentések sorba állnak. A számlálónövelés és a beszúrás egy tranzakcióban fut, ezért hiba esetén mindkettő visszagörgetődik, és nem keletkezik hézag.
- Törlő függvény nincs. A táblák RLS-sel zártak, policy nélkül, ezért a böngésző csak a `cm_*` függvényeken át ér el adatot.

Tesztelve: 60 párhuzamos mentés, közéjük kevert hibás mentésekkel, hézag és duplikáció nélkül.

## Jelszó

Az app a domapp.link közös jelszókapuját használja (`app_gates` tábla, `app = 'cinemore'`). A jelszót a domapp.link admin felületén lehet cserélni vagy kikapcsolni. Minden `cm_*` függvény szerveroldalon ellenőrzi a jelszót. 15 percen belül 10 hibás próbálkozás után a belépés 15 percre zárolódik.

## Felépítés

| Hely | Tartalom |
|---|---|
| `public/` | A kiszolgált statikus oldal (Netlify `publish`). |
| `public/config.js` | Supabase URL, publishable kulcs, felek adatai, felület-gyorsválasztók. |
| `public/assets/megrendelo-sablon.docx` | Tokenizált Word-sablon, ezt tölti ki a böngésző. |
| `sablon/cine001_megrendelo_eredeti.docx` | Az eredeti sablon. |
| `tools/prepare_template.py` | Az eredetiből elkészíti a tokenizált sablont. |
| `supabase/migrations/` | Adatbázisséma és függvények. |

### A sablon módosítása

1. Cseréld le a `sablon/cine001_megrendelo_eredeti.docx` fájlt. A kitöltendő helyeken maradjon a mostani sárga mintaszöveg.
2. Futtasd ezt a parancsot (kell hozzá: `pip install lxml`):

   ```bash
   python3 tools/prepare_template.py
   ```

3. Ha a felek adatai változnak, a `public/config.js` fájlban is írd át őket, mert a képernyős előnézet és a nyomtatás onnan dolgozik.

### Telepítés

Netlify-site: `cinemore-megrendelo` (https://cinemore-megrendelo.netlify.app). A `public/` mappát kell kitenni, build lépés nincs. A HTTP-fejlécek (CSP stb.) a `public/_headers` fájlban vannak.

Tervezett saját domain: `cinemore.domapp.link`. Ehhez a Cloudflare-ben egy CNAME rekord kell a `cinemore-megrendelo.netlify.app` címre (proxy nélkül, mint a premiernaplónál), a Netlify-site-on pedig be kell állítani a domaint.
