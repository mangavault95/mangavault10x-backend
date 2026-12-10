-- ============================================================
-- 038 — Il volume 13 di «Dororo e Hyakkimaru» registrato due volte
--
-- COME ESEGUIRLO:
--   npm run migra -- applica --si
--   (oppure Supabase → SQL Editor → incolla → Run)
--
-- È SICURO: toglie UNA riga di `acquisti`, e solo se il caso è proprio quello
-- sotto. Si può rieseguire: dopo la prima volta non trova più niente da togliere.
--
-- ------------------------------------------------------------
-- PERCHÉ
--
-- Il 10/12/2026 il vol. 13 di Dororo e Hyakkimaru è stato registrato due volte
-- (la lista «Da comprare» era rimasta indietro e il server non controllava:
-- vedi `senzaDoppioni` in services/acquisti.js). «Il vostro mese» lo contava
-- come 2 volumi e 14 € invece di 1 volume e 7 €.
--
-- Si toglie la riga PIÙ RECENTE, cioè il secondo tocco: la prima è quella che ha
-- portato il volume in casa. I numeri posseduti non cambiano (il 13 resta in
-- `NumeriPosseduti`): una riga di `acquisti` in più non li ha mai aumentati.
--
-- Condizioni, tutte insieme, o non si tocca niente:
--   - la serie è «Dororo e Hyakkimaru» (ID 42);
--   - esistono ESATTAMENTE due acquisti del solo vol. 13 nello stesso giorno.
-- Con una riga sola, o con tre, non c'è un doppione da togliere con certezza.
-- ============================================================

DO $$
DECLARE
  serie   integer;
  giorno  date;
  da_tog  bigint;
BEGIN
  SELECT "ID" INTO serie FROM "Manga" WHERE "ID" = 42 AND "Titolo" = 'Dororo e Hyakkimaru';

  IF serie IS NULL THEN
    RAISE NOTICE '038: la serie 42 non è «Dororo e Hyakkimaru»: non tocco niente.';
    RETURN;
  END IF;

  SELECT data_acquisto INTO giorno
    FROM acquisti
   WHERE manga_id = serie AND volume_da = 13 AND volume_a = 13
   GROUP BY data_acquisto
  HAVING COUNT(*) = 2
   ORDER BY data_acquisto DESC
   LIMIT 1;

  IF giorno IS NULL THEN
    RAISE NOTICE '038: nessuna coppia di acquisti del vol. 13: niente da togliere (già fatto?).';
    RETURN;
  END IF;

  SELECT id INTO da_tog
    FROM acquisti
   WHERE manga_id = serie AND volume_da = 13 AND volume_a = 13 AND data_acquisto = giorno
   ORDER BY id DESC
   LIMIT 1;

  DELETE FROM acquisti WHERE id = da_tog;

  RAISE NOTICE '038: tolto l''acquisto % (vol. 13 di Dororo e Hyakkimaru, %)', da_tog, giorno;
END
$$;
