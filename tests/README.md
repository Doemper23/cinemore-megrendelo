# Tesztek

Helyi PostgreSQL-en (16+) futnak, az éles Supabase érintése nélkül.

1. Indíts egy üres tesztadatbázist, és töltsd be a Supabase-utánzatot, majd a két migrációt sorban:

   ```bash
   psql -h <socket> -p 54329 -U postgres -f tests/supabase_stub.sql
   ```

   ```bash
   psql -h <socket> -p 54329 -U postgres -f supabase/migrations/20261210150000_cinemore_orders.sql
   ```

   ```bash
   psql -h <socket> -p 54329 -U postgres -f supabase/migrations/20261210200000_cinemore_v2.sql
   ```

2. Indítsd el az RPC-utánzatot (8787-es port) és a statikus kiszolgálót (8080-as port):

   ```bash
   python3 tests/mock_rpc.py <socket> 54329
   ```

   ```bash
   python3 -m http.server 8080 --bind 127.0.0.1 --directory public
   ```

3. Futtasd a böngészős tesztet (Playwright kell hozzá):

   ```bash
   PGHOST=<socket> node tests/e2e.js
   ```

A teszt lefedi a következőket: validáció, kezdő sorszám, mentés, Word-export tartalma, szerkesztés, XSS-escape, két böngészőből egyidejű mentés (eltérő azonosítók), lista, keresés, CSV, sztornó és visszaállítás, nyomtatási kép (1 oldal), jelszó és hibaszámláló, valamint a végén a hézagmentesség. Az éles Content-Security-Policy fejléc a `public/_headers` fájlból töltődik be.
