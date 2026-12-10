// CINEMORE megrendelőlap – beállítások.
// A Supabase publishable kulcs nyilvános (böngészőbe szánt) kulcs; az adatokat
// a szerveroldali cm_* függvények és az app_gates jelszó védik, nem ez a kulcs.
window.CM_CONFIG = {
  supabaseUrl: 'https://yykrimvaagjqqovkdjfo.supabase.co',
  supabaseKey: 'sb_publishable_K60mdX2e28vrwhjC7bgtDA_Dfn7NrY2',
  gateApp: 'cinemore',

  // Felület/típus gyorsválasztói (szabad szöveg is megadható).
  // Onscreen: díj a keretszerződés szerint (Ft / kontaktus / mp, az Etelka et_terms táblájából).
  // Display, Autókihelyezés: fix ár (nettó Ft), az app „Fix árak” listájából előtöltve.
  surfaces: ['Onscreen', 'Autókihelyezés', 'Display'],
  displayTypes: ['TV', 'LED', 'Projektor'],
  // Ár egyéb felületnél, és Onscreennél, ha az adott évre nincs díj az Etelkában
  defaultPrice: 'keretszerződés szerinti elszámolás',

  // A lapon szereplő felek. FIGYELEM: a Word-sablonban (sablon/…eredeti.docx)
  // ugyanezek az adatok szerepelnek; ha változnak, ott is javítani kell,
  // majd újra kell futtatni a tools/prepare_template.py szkriptet.
  seller: {
    role: 'Médiaértékesítő',
    name: 'CINEXT Kft.',
    signName: 'Cinext Kft.',
    address: '1082 Budapest, Futó utca 47-53.',
    taxNo: '25591451-2-42',
  },
  buyer: {
    role: 'Megrendelő',
    name: 'AD MAX Hungary Kft.',
    signName: 'AD MAX Hungary Kft.',
    address: '2161 Csomád, Kossuth Lajos út 79.',
    taxNo: '27900752-2-13',
  },
};
