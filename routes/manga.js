const express = require("express");
const router = express.Router();
const pool = require("../db");
const { richiediBiblioteca } = require("../services/biblioteca");
const { utenteScrive } = require("../services/utenti");
const { enrich } = require("../services/enrich");
const { limiteFontiEsterne } = require("../services/limite");
const { prossimoIdManga } = require("../services/idManga");
const { editoreCanonico } = require("../services/editori");
const { eseguiRapportoVolumi } = require("../services/rapportoVolumi");
const { scriviAcquisti } = require("../services/acquisti");

// --------------------------------------------------
// ENRICH — dati di una serie dalle fonti esterne
//
// Resta aperta — la usa anche il banco del bibliotecario, che risponde
// pure a chi non è entrato — ma con un tetto: ogni chiamata ne fa tre
// verso fuori (AniList, Google Books, il traduttore, che ha una quota
// giornaliera), e senza tetto chi trova l'indirizzo le spende lui.
// --------------------------------------------------
router.post("/enrich", limiteFontiEsterne, async (req, res) => {
  try {
    const { titolo, autore } = req.body;

    if (!titolo) {
      return res.status(400).json({ error: "Titolo mancante" });
    }

    const result = await enrich(titolo, autore);

    if (!result.trovato) {
      return res.json({ error: "Nessun risultato trovato", dettagli: result.errori });
    }

    // Il titolo lo decide l'utente: le fonti danno il romaji/giapponese,
    // ma in collezione vale l'edizione italiana.
    return res.json({ titolo, ...result });
  } catch (err) {
    console.error("❌ ENRICH ERROR:", err);
    return res.status(500).json({ error: err.message });
  }
});

// --------------------------------------------------
// ENRICH BULK — ricompila le schede incomplete.
//
// Lavora a lotti (default 20) per non sforare i limiti
// delle API e non far scadere la richiesta HTTP.
// Rilanciarlo finché "rimanenti" non arriva a zero.
// --------------------------------------------------
router.post("/enrich-bulk", richiediBiblioteca, async (req, res) => {
  const limit = Math.min(Number(req.body?.limit) || 20, 50);
  const soloTrame = Boolean(req.body?.soloTrame);
  const soloCover = Boolean(req.body?.soloCover);
  const soloGenere = Boolean(req.body?.soloGenere);

  try {
    // Le copertine che non sono né AnimeClick né AniList sono un problema a
    // parte: URL che si rompono (MyAnimeList) o cache temporanee che
    // scadono (gstatic). Queste schede possono essere complete sotto ogni
    // altro aspetto, quindi servono un filtro dedicato. Quelle di AnimeClick
    // sono la copertina italiana del volume 1 (services/copertineVolumi.js):
    // non sono un problema, e non si sostituiscono con la cover di AniList.
    //
    // Stessa storia per il genere: il filtro generico sotto non lo
    // controlla, quindi una scheda già completa per il resto (trama,
    // editore, disegnatore...) può restare senza genere per sempre
    // se non la si cerca esplicitamente.
    let filtro;

    if (soloCover) {
      filtro = `("CoverURL" IS NULL OR ("CoverURL" NOT LIKE '%anilist%' AND "CoverURL" NOT LIKE '%animeclick.it%'))`;
    } else if (soloTrame) {
      filtro = `"Trama" IS NULL`;
    } else if (soloGenere) {
      filtro = `("Genere" IS NULL OR TRIM("Genere") = '')`;
    } else {
      filtro = `("Trama" IS NULL OR "Editore" IS NULL OR "VolumiTotali" IS NULL
                 OR "Disegnatore" IS NULL OR "StatoSerie" IS NULL)`;
    }

    // L'offset serve a non riprovare all'infinito le schede che le
    // fonti non riescono a risolvere: senza di esso ogni lotto
    // riparte dalle stesse prime N e il conteggio non scende mai.
    const offset = Math.max(Number(req.body?.offset) || 0, 0);

    const { rows } = await pool.query(
      `SELECT "ID", "Titolo", "Autore" FROM "Manga" WHERE ${filtro}
       ORDER BY "ID" LIMIT $1 OFFSET $2`,
      [limit, offset]
    );

    const esiti = [];
    let quotaEsaurita = false;

    for (const riga of rows) {
      try {
        const dati = await enrich(riga.Titolo, riga.Autore, { traduci: !soloCover });

        if (!dati.trovato) {
          esiti.push({ id: riga.ID, titolo: riga.Titolo, esito: "non trovato" });
          continue;
        }

        // Regola: riempio solo i campi vuoti, non sovrascrivo mai un
        // valore già presente — potresti averlo corretto a mano.
        //
        // Unica eccezione la copertina: una cover AniList è meglio di
        // un URL che scade, quindi lì il dato nuovo vince — tranne se
        // la serie ha già la copertina di AnimeClick (quella del
        // volume 1 italiano): AniList ha l'edizione giapponese, e
        // sovrascriverla annullerebbe l'allineamento.
        await pool.query(
          `
          UPDATE "Manga" SET
            "Trama"           = COALESCE("Trama",           $1),
            "CoverURL"        = CASE WHEN "CoverURL" LIKE '%animeclick.it%' THEN "CoverURL"
                                     ELSE COALESCE($2, "CoverURL") END,
            "Genere"          = COALESCE("Genere",          $3),
            "Disegnatore"     = COALESCE("Disegnatore",     $4),
            "VolumiTotali"    = COALESCE("VolumiTotali",    $5),
            "Editore"         = COALESCE("Editore",         $6),
            "Isbn"            = COALESCE("Isbn",            $7),
            "PrezzoCopertina" = COALESCE("PrezzoCopertina", $8),
            "StatoSerie"      = COALESCE("StatoSerie",      $9),
            "TitoloOriginale" = COALESCE("TitoloOriginale", $10),
            "AnnoInizio"      = COALESCE("AnnoInizio",      $11)
          WHERE "ID" = $12
          `,
          [
            dati.trama,
            dati.coverurl,
            dati.genere,
            dati.disegnatore,
            dati.volumitotali,
            dati.editore,
            dati.isbn,
            dati.prezzoCopertina,
            dati.statoSerie,
            dati.titoloOriginale,
            dati.annoInizio,
            riga.ID
          ]
        );

        esiti.push({
          id: riga.ID,
          titolo: riga.Titolo,
          esito: "aggiornato",
          tramaInItaliano: dati.tramaInItaliano
        });
      } catch (err) {
        // Quota del traduttore finita: inutile continuare, le schede
        // successive resterebbero senza trama. Mi fermo e lo dico.
        if (err.quotaEsaurita) {
          esiti.push({ id: riga.ID, titolo: riga.Titolo, esito: "quota esaurita" });
          quotaEsaurita = true;
          break;
        }

        esiti.push({ id: riga.ID, titolo: riga.Titolo, esito: "errore", messaggio: err.message });
      }

      // AniList consente 90 richieste/minuto: mi tengo largo.
      await new Promise((r) => setTimeout(r, 800));
    }

    const { rows: conteggio } = await pool.query(
      `SELECT COUNT(*)::int AS rimanenti FROM "Manga" WHERE ${filtro}`
    );

    return res.json({
      elaborati: esiti.length,
      aggiornati: esiti.filter((e) => e.esito === "aggiornato").length,
      conTramaItaliana: esiti.filter((e) => e.tramaInItaliano).length,
      rimanenti: conteggio[0].rimanenti,
      quotaEsaurita,
      messaggio: quotaEsaurita
        ? "Quota giornaliera del traduttore esaurita: riprendi domani."
        : undefined,
      esiti
    });
  } catch (err) {
    console.error("❌ ENRICH BULK ERROR:", err);
    return res.status(500).json({ error: "Errore server" });
  }
});

// --------------------------------------------------
// RAPPORTO VOLUMI — quanti volumi sono usciti in Italia.
//
// Chiamata dal job mensile su GitHub Actions (vedi
// .github/workflows/rapporto-volumi.yml), non da un browser: niente
// login admin, un segreto condiviso nell'header. `requireAuth` usa
// un JWT pensato per una sessione umana con scadenza breve, qui serve
// invece un token fisso che uno scheduler possa riusare per sempre.
//
// `timingSafeEqual` invece di `===`: altrimenti il tempo di risposta
// rivelerebbe quanti caratteri del segreto sono giusti, un carattere
// alla volta.
const crypto = require("crypto");

function richiedeSegretoCron(req, res, next) {
  const atteso = process.env.CRON_SECRET;
  const ricevuto = req.headers["x-cron-secret"] || "";

  if (!atteso) {
    return res.status(500).json({ error: "CRON_SECRET non configurato" });
  }

  const bufAtteso = Buffer.from(atteso);
  const bufRicevuto = Buffer.from(String(ricevuto));

  if (bufAtteso.length !== bufRicevuto.length || !crypto.timingSafeEqual(bufAtteso, bufRicevuto)) {
    return res.status(403).json({ error: "Segreto non valido" });
  }

  return next();
}

router.post("/rapporto-volumi", richiedeSegretoCron, async (req, res) => {
  const scrivi = req.body?.scrivi !== false; // il job schedulato scrive di default
  const pagine = require("../services/pagineAnimeClick");
  const { serieDaControllare } = require("../services/rapportoVolumi");

  // ⚠️ Da Render AnimeClick risponde 403: le pagine le scarica GitHub Actions
  // (`rapporto-volumi.yml`) e le lascia in tabella; qui si leggono da lì e non si apre mai la rete
  // verso AnimeClick. Una serie la cui pagina non è arrivata (GitHub si ferma al primo rifiuto)
  // risulta «errore» e il giro prosegue con la riserva, l'archivio di Fumettologica.
  const fetchImpl = pagine.fetchDaPagine(pool);
  const controllaStato = req.body?.controllaStato === true; // solo il giro mensile
  let urls = [];

  try {
    urls = (await serieDaControllare(pool)).flatMap((s) => pagine.urlsRapportoSerie(s, { controllaStato }));

    const risultato = await eseguiRapportoVolumi(pool, { scrivi, controllaStato, fetchImpl });

    console.log(
      `📚 Rapporto volumi: ${risultato.scritte} aggiornate su ${risultato.mappate} mappate, ${risultato.concluse.length} passate a conclusa ` +
        `(${scrivi ? "scrittura" : "prova a vuoto"})`
    );

    return res.json(risultato);
  } catch (err) {
    console.error("❌ RAPPORTO VOLUMI ERROR:", err);
    return res.status(500).json({ error: "Errore server" });
  } finally {
    await pagine.pulisci(pool, urls);
  }
});

// --------------------------------------------------
// LOGIN — il vecchio indirizzo.
//
// Adesso l'accesso sta in routes/utenti.js insieme a registrazione e
// approvazioni, che è dove uno va a cercarlo. Questo resta perché è
// l'indirizzo che il sito pubblicato chiama da mesi: un browser con la
// vecchia versione in cache non deve trovarsi la porta murata.
// --------------------------------------------------
// Con lo stesso tetto ai tentativi dell'indirizzo nuovo, e proprio lo
// stesso contatore: altrimenti questa sarebbe la porta di servizio da
// cui provare password senza limiti.
router.post(
  "/login",
  (req, res, next) => require("./utenti").limiteAccesso(req, res, next),
  (req, res) => require("./utenti").gestisciLogin(req, res)
);

// --------------------------------------------------
// UPDATE MANGA
// --------------------------------------------------
const CAMPI_AGGIORNABILI = {
  titolo: "Titolo",
  autore: "Autore",
  disegnatore: "Disegnatore",
  genere: "Genere",
  // Il pubblico dell'opera (shonen, seinen, shojo...). È una cosa
  // diversa dal genere e sta in una colonna sua: "Drama" dice di cosa
  // parla, "seinen" per chi è stato scritto. La riempie
  // `scripts/categorie.js` leggendola da AnimeClick; qui si corregge a
  // mano quando la scheda altrui sbaglia.
  categoria: "Categoria",
  trama: "Trama",
  coverurl: "CoverURL",
  editore: "Editore",
  costo: "Costo",
  volumiposseduti: "VolumiPosseduti",
  // Dal 02/11/2026 (022) QUALI volumi, non solo quanti: un elenco di
  // numeri. Il conteggio qui sopra resta accettato — la Gestione lo
  // scrive ancora — e il trigger della 022 li tiene d'accordo.
  numeriposseduti: "NumeriPosseduti",
  volumitotali: "VolumiTotali",
  // `valutazione` non è più un campo della scheda: il voto è di una
  // persona, non della serie, e si scrive da /updateRating.
  statoSerie: "StatoSerie",
  prezzoCopertina: "PrezzoCopertina",
  isbn: "Isbn",
  annoInizio: "AnnoInizio",
  titoloOriginale: "TitoloOriginale",
  preferito: "Preferito",
  // `droppato` è uscito di qui insieme a `valutazione`, e per lo stesso
  // motivo: mollare una serie è di chi legge, non della serie. Si
  // scrive da /api/letture-droppate.
  //
  // `smessa` invece È della serie (026, 13/11/2026): «non la compriamo
  // più», in comune ai due lettori. Arriva come sì/no e si scrive come
  // data — da quel giorno spariscono le sue uscite (vedi `valoreDi`).
  smessa: "SmessaIl",
  edizione: "Edizione",
  operaId: "OperaId",
  // La scheda AnimeClick della serie (sql/006): la porta «Compila dal titolo»
  // del sito, letta da Vercel (api/scheda-italiana.js nel frontend), e fa entrare
  // la serie nel controllo dei volumi italiani e delle copertine, come fa il bot.
  animeClickId: "AnimeClickID"
};

const MASSIMO_NUMERI = 500;

/**
 * Il valore da scrivere per un campo, o un errore.
 *
 * Quasi tutti i campi passano come arrivano. L'elenco dei volumi no: è
 * l'unico che è una lista, e una lista sbagliata (un «3» stringa, uno
 * zero, mille voci) deve fermarsi qui con un messaggio, non arrivare a
 * Postgres come errore di tipo.
 */
function valoreDi(chiave, valore) {
  // Sì = da adesso; no = la si segue di nuovo. Una data mandata dal
  // browser non si accetta: «da quando» lo sa il server, non l'orologio
  // del telefono.
  if (chiave === "smessa") {
    if (typeof valore !== "boolean") return { errore: "«smessa» è un sì o un no" };

    return { valore: valore ? new Date() : null };
  }

  // L'editore si scrive sempre allo stesso modo, qualunque cosa mandi il
  // browser (services/editori.js): una variante diventerebbe una voce nuova
  // nel filtro e una serie senza logo. Vuoto o solo spazi → NULL.
  if (chiave === "editore") return { valore: editoreCanonico(valore) };

  if (chiave === "animeClickId") {
    if (valore === null || valore === "") return { valore: null };

    const id = Number(valore);

    if (!Number.isInteger(id) || id < 1 || id > 999_999_999) return { errore: "AnimeClickID non valido" };

    return { valore: id };
  }

  if (chiave !== "numeriposseduti") return { valore: valore === "" ? null : valore };

  if (!Array.isArray(valore) || valore.length > MASSIMO_NUMERI) {
    return { errore: "L'elenco dei volumi non è valido" };
  }

  const numeri = valore.map(Number);

  if (numeri.some((n) => !Number.isInteger(n) || n < 1)) {
    return { errore: "I volumi sono numeri interi dall'1 in su" };
  }

  return { valore: [...new Set(numeri)].sort((a, b) => a - b) };
}

/**
 * Aggiorna una scheda. Se fra i campi ci sono i NUMERI posseduti e ne
 * compaiono di nuovi, ognuno è un volume entrato in casa: si scrive
 * anche l'acquisto (03/11/2026).
 *
 * Prima i volumi segnati dalla scheda non lasciavano traccia in
 * `acquisti`, e «Il vostro mese» — che conta gli acquisti — non li
 * vedeva: i volumi sparsi di Yu-Gi-Oh di ottobre erano in collezione e
 * non nel riassunto. Ora la scheda fa quello che fanno il bot e la
 * casella Cerca: le stesse regole di `services/acquisti.js` (blocchi
 * contigui, prezzo diviso in proporzione), con data di oggi e il prezzo
 * di copertina della serie (o il costo) come stima.
 *
 * Solo i numeri AGGIUNTI contano: salvare la scheda con lo stesso
 * elenco, o con qualche numero in meno, non scrive niente. Chi sta
 * sistemando l'archivio e NON vuole registrare acquisti manda
 * `senzaAcquisto: true`.
 */
async function aggiornaManga(id, body) {
  const set = [];
  const valori = [];
  let nuoviNumeri = null;

  for (const [chiave, colonna] of Object.entries(CAMPI_AGGIORNABILI)) {
    if (body[chiave] === undefined) continue;

    const { valore, errore } = valoreDi(chiave, body[chiave]);

    if (errore) return { errore };

    if (chiave === "numeriposseduti") nuoviNumeri = valore;

    valori.push(valore);
    set.push(`"${colonna}" = $${valori.length}`);
  }

  if (set.length === 0) {
    return { errore: "Nessun campo da aggiornare" };
  }

  // Anche il solo conteggio («Posseduti» in Gestione): il trigger della 022
  // ne ricava i numeri, e quelli nuovi sono volumi entrati in casa.
  const registra =
    (nuoviNumeri !== null || body.volumiposseduti !== undefined) && body.senzaAcquisto !== true;

  valori.push(id);

  const cliente = await pool.connect();

  try {
    await cliente.query("BEGIN");

    let aggiunti = [];
    let unitario = 0;
    let avevo = null;

    if (registra) {
      const { rows: prima } = await cliente.query(
        `SELECT "NumeriPosseduti", "PrezzoCopertina", "Costo" FROM "Manga" WHERE "ID" = $1 FOR UPDATE`,
        [id]
      );

      if (prima.length === 0) {
        await cliente.query("ROLLBACK");
        return { errore: "Record non trovato" };
      }

      avevo = new Set((prima[0].NumeriPosseduti || []).map(Number));

      // Il prezzo scritto nella stessa richiesta vale più di quello vecchio.
      unitario = Number(body.prezzoCopertina ?? prima[0].PrezzoCopertina) || Number(body.costo ?? prima[0].Costo) || 0;
    }

    const { rows } = await cliente.query(
      `UPDATE "Manga" SET ${set.join(", ")} WHERE "ID" = $${valori.length} RETURNING *`,
      valori
    );

    if (rows.length === 0) {
      await cliente.query("ROLLBACK");
      return { errore: "Record non trovato" };
    }

    if (avevo) {
      // I numeri DOPO il trigger: con il solo conteggio li sceglie lui.
      aggiunti = (rows[0].NumeriPosseduti || []).map(Number).filter((n) => !avevo.has(n));

      await scriviAcquisti(cliente, id, aggiunti, unitario);

      // Un volume tolto lo stesso giorno in cui era entrato è un tocco
      // sbagliato (il «+» del contatore premuto due volte): il suo acquisto
      // si toglie, o il mese conterebbe un volume che in casa non c'è.
      // Gli acquisti dei giorni prima restano: sono storia.
      const dopo = new Set((rows[0].NumeriPosseduti || []).map(Number));
      const tolti = [...avevo].filter((n) => !dopo.has(n));

      if (tolti.length) {
        await cliente.query(
          `DELETE FROM acquisti
            WHERE manga_id = $1 AND data_acquisto = $2::date
              AND volume_da = volume_a AND volume_da = ANY($3::int[])`,
          [id, require("../services/usciteManga").oggiInItalia(), tolti]
        );
      }
    }

    await cliente.query("COMMIT");

    return { riga: rows[0], acquistiRegistrati: aggiunti };
  } catch (errore) {
    await cliente.query("ROLLBACK").catch(() => {});
    throw errore;
  } finally {
    cliente.release();
  }
}

// --------------------------------------------------
// CREA MANGA — una serie nuova, direttamente in collezione.
//
// Riusa la stessa mappa CAMPI_AGGIORNABILI dell'update: i campi
// accettati sono identici, così una scheda creata a mano e una
// modificata dopo passano dallo stesso filtro di sicurezza.
// --------------------------------------------------
router.post("/", richiediBiblioteca, async (req, res) => {
  try {
    const { titolo } = req.body;

    if (!titolo || !String(titolo).trim()) {
      return res.status(400).json({ error: "Titolo obbligatorio" });
    }

    // "ID" non ha un default automatico in questa tabella (nessuna
    // sequenza collegata) — va calcolato a mano, o l'INSERT fallisce
    // con "null value in column ID". Stessa ricetta già usata in
    // wishlistActions.js per portare una serie dalla wishlist qui.
    const colonne = ['"ID"', '"Titolo"'];
    const valori = [null, String(titolo).trim()];

    for (const [chiave, colonna] of Object.entries(CAMPI_AGGIORNABILI)) {
      if (chiave === "titolo" || req.body[chiave] === undefined) continue;

      const { valore, errore } = valoreDi(chiave, req.body[chiave]);

      if (errore) return res.status(400).json({ error: errore });

      valori.push(valore);
      colonne.push(`"${colonna}"`);
    }

    // Il giorno in cui la serie entra in collezione. Non è fra i campi
    // modificabili (CAMPI_AGGIORNABILI): lo decide il server, una volta, alla
    // creazione. Prima restava vuoto per tutte le serie nate dal sito.
    colonne.push('"DataAggiunta"');
    valori.push(require("../services/usciteManga").oggiInItalia());

    const segnaposto = colonne.map((_, i) => `$${i + 1}`).join(", ");

    // Leggere il massimo e scrivere il successivo sono due passi: due
    // creazioni nello stesso istante (dal sito e dal bot, o un doppio
    // tocco) leggerebbero lo stesso numero. Il lucchetto mette in fila
    // chi sta scegliendo un identificativo — vedi `prossimoIdManga`.
    const cliente = await pool.connect();
    let rows;
    let acquistiRegistrati = [];

    try {
      await cliente.query("BEGIN");

      valori[0] = await prossimoIdManga(cliente);

      ({ rows } = await cliente.query(
        `INSERT INTO "Manga" (${colonne.join(", ")}) VALUES (${segnaposto}) RETURNING *`,
        valori
      ));

      // I volumi con cui la serie nasce sono entrati in casa oggi, e «Il
      // vostro mese» li deve contare. Chi sta solo catalogando volumi che
      // aveva da prima manda `senzaAcquisto: true`.
      if (req.body.senzaAcquisto !== true) {
        acquistiRegistrati = await scriviAcquisti(
          cliente,
          rows[0].ID,
          rows[0].NumeriPosseduti,
          Number(rows[0].PrezzoCopertina) || Number(rows[0].Costo) || 0
        );
      }

      await cliente.query("COMMIT");
    } catch (errore) {
      await cliente.query("ROLLBACK").catch(() => {});
      throw errore;
    } finally {
      cliente.release();
    }

    // `acquistiRegistrati`: i numeri entrati in «Il vostro mese». Il sito lo
    // mostra, e se manca sa che parla con un server non aggiornato.
    return res.status(201).json({ success: true, creato: rows[0], acquistiRegistrati });
  } catch (err) {
    console.error("❌ CREA MANGA ERROR:", err);
    return res.status(500).json({ error: "Errore server" });
  }
});

/**
 * PUT /api/manga/:id/copertine-volumi/:numero — sceglie a mano la copertina
 * di un volume (`{ copertina: "https://…" }`), o la toglie (`{ copertina: null }`).
 * Una copertina scelta così il giro di AnimeClick non la riscrive (sql/034).
 */
router.put("/:id/copertine-volumi/:numero", richiediBiblioteca, async (req, res) => {
  try {
    const mangaId = Number(req.params.id);
    const numero = Number(req.params.numero);

    if (!Number.isInteger(mangaId)) return res.status(400).json({ error: "Serie non valida" });

    const esito = await require("../services/copertineVolumi").scegli(pool, mangaId, numero, req.body?.copertina);

    if (esito.errore) return res.status(400).json({ error: esito.errore });

    return res.json({ success: true, ...esito });
  } catch (err) {
    if (err.code === "23503") return res.status(404).json({ error: "Serie non trovata" });
    // La 034 non è ancora passata.
    if (err.code === "42703") return res.status(503).json({ error: "Manca la migrazione 034: eseguila prima" });

    console.error("MANGA COPERTINA VOLUME ERROR:", err);

    return res.status(500).json({ error: "Errore server" });
  }
});

router.put("/:id", richiediBiblioteca, async (req, res) => {
  try {
    const esito = await aggiornaManga(req.params.id, req.body);

    if (esito.errore) {
      return res.status(esito.errore === "Record non trovato" ? 404 : 400).json({ error: esito.errore });
    }

    return res.json({ success: true, updated: esito.riga });
  } catch (err) {
    console.error("❌ PUT UPDATE MANGA ERROR:", err);
    return res.status(500).json({ error: "Errore server" });
  }
});

router.post("/update", richiediBiblioteca, async (req, res) => {
  try {
    const { id, ...campi } = req.body;

    if (!id) return res.status(400).json({ error: "ID mancante" });

    const esito = await aggiornaManga(id, campi);

    if (esito.errore) {
      return res.status(esito.errore === "Record non trovato" ? 404 : 400).json({ error: esito.errore });
    }

    return res.json({ success: true, updated: esito.riga });
  } catch (err) {
    console.error("❌ POST UPDATE MANGA ERROR:", err);
    return res.status(500).json({ error: "Errore server" });
  }
});

// --------------------------------------------------
// ELIMINA UNA SCHEDA
//
// Serve per le schede sbagliate (un doppione, una serie creata per
// prova) e per quelle che non si hanno più. Non c'è un cestino: la
// riga sparisce, quindi la conferma sta nell'interfaccia e qui si
// risponde con l'elenco di quello che se n'è andato insieme.
//
// `acquisti` e `prezzi_mercato` hanno il vincolo con ON DELETE
// CASCADE e si puliscono da soli. `reading_history` e
// `reading_sessions` no: hanno un `manga_id` senza vincolo, e senza
// queste due righe resterebbero lì a puntare a una scheda che non
// esiste più.
// --------------------------------------------------
router.delete("/:id", richiediBiblioteca, async (req, res) => {
  let cliente;

  try {
    // Dentro il `try`: se il database non dà una connessione, Express 4
    // non raccoglie il rifiuto di una funzione async e la richiesta
    // resterebbe appesa senza risposta.
    cliente = await pool.connect();

    await cliente.query("BEGIN");

    const { rows: scheda } = await cliente.query(
      `SELECT "Titolo" FROM "Manga" WHERE "ID" = $1`,
      [req.params.id]
    );

    if (scheda.length === 0) {
      await cliente.query("ROLLBACK");
      return res.status(404).json({ error: "Record non trovato" });
    }

    // Contati prima: dopo la DELETE non c'è più niente da contare, e
    // dire cosa si è portata via è metà del valore della risposta.
    const { rows: conteggi } = await cliente.query(
      `SELECT
         (SELECT COUNT(*) FROM acquisti          WHERE manga_id = $1)::int AS acquisti,
         (SELECT COUNT(*) FROM reading_history   WHERE manga_id = $1)::int AS letture,
         (SELECT COUNT(*) FROM reading_sessions  WHERE manga_id = $1)::int AS sessioni,
         (SELECT COUNT(*) FROM prezzi_mercato    WHERE manga_id = $1)::int AS prezzi,
         (SELECT COUNT(*) FROM "Manga"           WHERE "OperaId" = $1)::int AS sorelle`,
      [req.params.id]
    );

    await cliente.query(`DELETE FROM reading_history  WHERE manga_id = $1`, [req.params.id]);
    await cliente.query(`DELETE FROM reading_sessions WHERE manga_id = $1`, [req.params.id]);
    await cliente.query(`DELETE FROM "Manga" WHERE "ID" = $1`, [req.params.id]);

    await cliente.query("COMMIT");

    return res.json({
      success: true,
      eliminata: String(scheda[0].Titolo).trim(),
      insieme: conteggi[0]
    });
  } catch (err) {
    await cliente?.query("ROLLBACK").catch(() => {});
    console.error("❌ DELETE MANGA ERROR:", err);
    return res.status(500).json({ error: "Errore server" });
  } finally {
    cliente?.release();
  }
});

// --------------------------------------------------
// VOTO
//
// Non è più una colonna della serie ma una riga per (serie, persona):
// la stessa opera ha due giudizi, e nessuno dei due è "il" voto.
//
// Chi vota lo dice il token, mai il corpo della richiesta: altrimenti
// basterebbe cambiare un numero per votare al posto dell'altra persona.
//
// Mezze stelle ammesse: 0.5, 1, 1.5 … 5. `rating` nullo cancella il
// voto — togliere un giudizio dato per sbaglio deve essere possibile,
// e "non votato" non è lo zero.
// --------------------------------------------------
router.post("/updateRating", richiediBiblioteca, async (req, res) => {
  const { id, rating } = req.body;

  const serie = Number(id);

  if (!Number.isInteger(serie)) {
    return res.status(400).json({ error: "Serie non valida" });
  }

  try {
    const utenteId = await utenteScrive(req);

    if (!utenteId) {
      return res.status(500).json({ error: "Utente non riconosciuto" });
    }

    if (rating === null || rating === undefined || rating === "" || Number(rating) === 0) {
      await pool.query(`DELETE FROM voti WHERE manga_id = $1 AND utente_id = $2`, [
        serie,
        utenteId
      ]);

      return res.json({ success: true, voto: null });
    }

    const voto = Number(rating);

    if (!(voto >= 0.5 && voto <= 5) || Math.round(voto * 2) !== voto * 2) {
      return res.status(400).json({ error: "Voto non valido: da 0,5 a 5, a mezze stelle." });
    }

    const { rows } = await pool.query(
      `
      INSERT INTO voti (manga_id, utente_id, voto)
      VALUES ($1, $2, $3)
      ON CONFLICT (manga_id, utente_id)
      DO UPDATE SET voto = EXCLUDED.voto, aggiornato_il = NOW()
      RETURNING voto
      `,
      [serie, utenteId, voto]
    );

    return res.json({ success: true, voto: Number(rows[0].voto) });
  } catch (err) {
    console.error("❌ UPDATE RATING ERROR:", err);
    return res.status(500).json({ error: "Errore server" });
  }
});

// --------------------------------------------------
// LETTURA
//
// Ogni scheda si porta dietro i voti di tutti in un campo solo
// (`Voti`), invece di una colonna per persona: le persone possono
// diventare tre, le colonne no. Il browser ne pesca uno — il tuo — e
// mostra gli altri accanto.
//
// Stessa cosa per `Droppate`, che dal 011 non è più la colonna
// "Droppato": mollare una serie è una decisione di chi legge, e qui
// arriva l'elenco di chi l'ha presa. Il browser guarda se ci sei tu.
//
// E per `Note` e `Lettori`, dal 012. Viaggiano attaccate alla scheda
// invece che in una richiesta a parte perché è la stessa domanda:
// dell'opera si vuole sapere tutto insieme, e la collezione è già
// l'unica cosa che il browser scarica per disegnare qualunque pagina.
// `Lettori` dice chi ne ha letto almeno un volume e quanti: serve al
// filtro "lette da" in collezione e alla classifica in "in lettura".
// Il conteggio viaggia insieme al nome apposta — con quello la
// classifica di CHIUNQUE si disegna senza chiedere niente al server,
// e passare da un lettore all'altro è istantaneo invece di essere
// un'altra attesa di Render che si sveglia.
//
// `AND u.biblioteca` su tutt'e quattro: dalla 018 la biblioteca è di
// casa, e chi si è registrato per la videoteca di qua non ha niente di
// suo. Le righe che aveva lasciato prima non si cancellano — restano
// dov'erano e tornerebbero il giorno in cui il proprietario gli
// aprisse la porta — ma smettono di comparire, perché un voto accanto
// a una scheda dice "questa serie l'abbiamo giudicata in tre", e non è
// vero.
//
// La JOIN è una sottoquery e non un GROUP BY sull'intera tabella
// apposta: `SELECT *` deve continuare a restituire le colonne di
// "Manga" come sono, senza che aggiungere una colonna domani obblighi
// a toccare anche il raggruppamento.
// --------------------------------------------------
// Chi conta come "di casa". È un pezzo di SQL e non un valore perché
// prima della 018 la colonna non esiste: in quel caso vale TRUE, cioè
// la biblioteca com'era ieri, invece di una collezione senza più un
// voto (che è quello che succederebbe cadendo nel ripiego qui sotto).
const DI_CASA = 'u.biblioteca';

const schedeComplete = (diCasa) => `
      SELECT
        m.*,
        COALESCE(
          (
            SELECT json_agg(
                     json_build_object(
                       'utenteId', v.utente_id,
                       'nickname', u.nickname,
                       'proprietario', u.proprietario,
                       'voto', v.voto::float
                     )
                     ORDER BY u.proprietario DESC, u.creato_il ASC
                   )
            FROM voti v
            JOIN utenti u ON u.id = v.utente_id
            WHERE v.manga_id = m."ID" AND ${diCasa}
          ),
          '[]'::json
        ) AS "Voti",
        COALESCE(
          (
            SELECT json_agg(
                     json_build_object(
                       'utenteId', d.utente_id,
                       'proprietario', u.proprietario
                     )
                     ORDER BY u.proprietario DESC, u.creato_il ASC
                   )
            FROM letture_droppate d
            JOIN utenti u ON u.id = d.utente_id
            WHERE d.manga_id = m."ID" AND ${diCasa}
          ),
          '[]'::json
        ) AS "Droppate",
        COALESCE(
          (
            SELECT json_agg(
                     json_build_object(
                       'id', n.id,
                       'utenteId', n.utente_id,
                       'nickname', u.nickname,
                       'colore', u.colore,
                       'testo', n.testo,
                       'creataIl', n.creata_il,
                       'aggiornataIl', n.aggiornata_il
                     )
                     ORDER BY n.creata_il ASC
                   )
            FROM note_serie n
            JOIN utenti u ON u.id = n.utente_id
            WHERE n.manga_id = m."ID" AND ${diCasa}
          ),
          '[]'::json
        ) AS "Note",
        COALESCE(
          (
            SELECT json_agg(
                     json_build_object('utenteId', t.utente_id, 'volumi', t.quanti)
                     ORDER BY t.quanti DESC
                   )
            FROM (
              SELECT h.utente_id, COUNT(DISTINCT h.volume)::int AS quanti
              FROM reading_history h
              JOIN utenti u ON u.id = h.utente_id
              WHERE h.manga_id = m."ID" AND ${diCasa}
              GROUP BY h.utente_id
            ) t
          ),
          '[]'::json
        ) AS "Lettori"
      FROM "Manga" m
      ORDER BY m."ID" DESC
`;

router.get("/", async (req, res) => {
  try {
    const { rows } = await pool.query(schedeComplete(DI_CASA));

    return res.json(rows);
  } catch (err) {
    // La 018 non è ancora passata: si rifà la stessa domanda senza il
    // filtro, cioè come il sito rispondeva ieri. Prima di questo
    // tentativo si finiva dritti nel ripiego qui sotto, che è una
    // collezione senza un voto e senza una nota — un guasto molto più
    // grosso di quello che si stava aggirando.
    if (err.code === "42703") {
      try {
        const { rows } = await pool.query(schedeComplete("TRUE"));

        return res.json(rows);
      } catch {
        /* niente da fare: si prova il ripiego vero, qui sotto */
      }
    }

    // Prima delle migrazioni 009, 011 e 012 le tabelle dei voti, delle
    // droppate e delle note non esistono: la collezione deve poter
    // arrivare lo stesso, o il sito è vuoto finché lo script non gira
    // su Supabase. (42703 = la colonna `colore` non c'è ancora.)
    if (err.code === "42P01" || err.code === "42703") {
      try {
        const { rows } = await pool.query(`SELECT * FROM "Manga" ORDER BY "ID" DESC`);
        return res.json(
          rows.map((r) => ({ ...r, Voti: [], Droppate: [], Note: [], Lettori: [] }))
        );
      } catch (err2) {
        console.error("❌ GET MANGA ERROR:", err2);
        return res.status(500).json({ error: "Errore server" });
      }
    }

    console.error("❌ GET MANGA ERROR:", err);
    return res.status(500).json({ error: "Errore server" });
  }
});

// Vista arricchita: completamento, spesa stimata, schede incomplete.
/**
 * GET /api/manga/uscite?giorni=7 — i volumi in uscita per le serie che
 * avete, nella stessa edizione (vedi `services/usciteManga.js`).
 *
 * Si legge senza entrare, come la collezione. Se AnimeClick non
 * risponde la home deve restare in piedi: si risponde con un elenco
 * vuoto e `errore`, non con un 502 che spegnerebbe la sezione intera.
 */
router.get("/uscite", async (req, res) => {
  const giorni = Math.min(Math.max(Number(req.query.giorni) || 7, 1), 45);

  try {
    const uscite = await require("../services/usciteManga").usciteDellaCollezione(pool, { giorni });

    return res.json({ uscite });
  } catch (err) {
    console.error("MANGA USCITE ERROR:", err.message);

    return res.json({ uscite: [], errore: "Le uscite non si leggono adesso" });
  }
});

/**
 * GET /api/manga/uscite/archivio?mese=2026-10&tutte=1 — le uscite di un
 * mese, passato o futuro, dal calendario che abbiamo messo da parte
 * (`uscite_manga`, vedi sql/023).
 *
 * Senza `tutte` sono solo quelle delle serie in collezione; con
 * `tutte=1` tutte quelle che AnimeClick elenca, e per le serie che non
 * avete `serie` è null e il nome sta in `serieNome`. Si legge senza
 * entrare, come `/uscite`.
 */
router.get("/uscite/archivio", async (req, res) => {
  const mese = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.mese || "")
    ? req.query.mese
    : new Date().toISOString().slice(0, 7);

  const [anno, m] = mese.split("-").map(Number);
  const ultimo = new Date(Date.UTC(anno, m, 0)).getUTCDate();
  const { usciteTra, piuGiorni } = require("../services/usciteManga");

  try {
    const uscite = await usciteTra(pool, {
      // «dopo» è esclusa: per avere il primo del mese si parte dall'ultimo di quello prima.
      dopo: piuGiorni(`${mese}-01`, -1),
      fino: `${mese}-${String(ultimo).padStart(2, "0")}`,
      soloMie: req.query.tutte !== "1"
    });

    return res.json({ mese, uscite });
  } catch (err) {
    console.error("MANGA USCITE ARCHIVIO ERROR:", err.message);

    return res.status(500).json({ error: "Errore server" });
  }
});

/**
 * POST /api/manga/uscite/aggiorna — il giro quotidiano che mette da
 * parte il calendario di AnimeClick (vedi `registraCalendario`).
 * Protetta dal solo segreto del cron, come il calendario anime.
 *
 *   {"prova": true}   legge e conta, ma non scrive
 */
router.post("/uscite/aggiorna", richiedeSegretoCron, async (req, res) => {
  const scrivi = req.body?.prova !== true;

  try {
    const esito = await require("../services/usciteManga").registraCalendario(pool, { scrivi });

    console.log(
      `📚 Calendario manga: ${esito.lette} uscite lette (${esito.meseScorso} dal mese scorso), ` +
        `${esito.scritte} nuove o cambiate${scrivi ? "" : " — prova a vuoto"}`
    );

    return res.json({ success: true, ...esito });
  } catch (err) {
    console.error("MANGA USCITE AGGIORNA ERROR:", err);

    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/manga/copertine-volumi — la copertina di ogni volume, per chi
 * guarda: `{ base, copertine: { [idSerie]: { [numero]: percorso } } }`.
 * Pubblica come la collezione; cambia di rado, quindi il browser la tiene un'ora.
 */
router.get("/copertine-volumi", async (req, res) => {
  try {
    const esito = await require("../services/copertineVolumi").tutte(pool);

    res.set("Cache-Control", "public, max-age=3600");

    return res.json(esito);
  } catch (err) {
    console.error("MANGA COPERTINE VOLUMI ERROR:", err);

    // Senza, il sito mostra la copertina della serie: non è un guasto da mostrare.
    return res.json({ base: "", copertine: {} });
  }
});

/**
 * POST /api/manga/copertine/allinea — porta la copertina di ogni serie a quella
 * del suo volume 1 (vedi `allineaSerie` in `services/copertineVolumi.js`).
 *
 *   {"prova": true}   conta e dice cosa cambierebbe, senza scrivere
 *   {}                scrive
 *
 * Serve a sistemare in una volta le serie le cui copertine di volume sono già
 * state lette (le concluse non si rileggono più): lo lancia a mano il lavoro
 * «Copertine dei volumi» su GitHub. Protetta dal segreto del cron.
 */
router.post("/copertine/allinea", richiedeSegretoCron, async (req, res) => {
  try {
    const scrivi = req.body?.prova !== true;
    const esito = await require("../services/copertineVolumi").allineaSerie(pool, { scrivi });

    console.log(`COPERTINE ALLINEA: ${esito.cambiate} serie su ${esito.esaminate}${scrivi ? "" : " — prova a vuoto"}`);

    return res.json({
      success: true,
      scritto: scrivi,
      esaminate: esito.esaminate,
      cambiate: esito.cambiate,
      // Il giro le stampa nel registro: un elenco lungo non serve a nessuno.
      elenco: esito.elenco.slice(0, 300)
    });
  } catch (err) {
    // La 030 non è ancora passata: non c'è niente da allineare.
    if (err.code === "42P01") return res.status(503).json({ error: "Manca la migrazione 030: eseguila prima" });

    console.error("MANGA COPERTINE ALLINEA ERROR:", err);

    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/manga/copertine/da-leggere?quanti=20 — le prossime serie di cui
 * leggere la pagina delle edizioni (vedi `services/copertineVolumi.js`).
 * Con `&titolo=berserk` solo le serie che hanno quel pezzo nel titolo, senza le
 * regole su quando rileggere (per rileggerne una a mano).
 * Risponde anche se AnimeClick è in pausa: in quel caso l'elenco è vuoto.
 * Protetta dal segreto del cron.
 */
router.get("/copertine/da-leggere", richiedeSegretoCron, async (req, res) => {
  try {
    const fonti = require("../services/fontiStato");

    if (!fonti.puoiTentare(await fonti.leggi(pool, "animeclick"))) {
      return res.json({ serie: [], in_pausa: true });
    }

    const serie = await require("../services/copertineVolumi").daLeggere(pool, { quanti: req.query.quanti, titolo: req.query.titolo });

    return res.json({ serie, in_pausa: false });
  } catch (err) {
    console.error("MANGA COPERTINE DA LEGGERE ERROR:", err);

    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/manga/copertine/pagina — riceve la pagina delle edizioni di UNA
 * serie, scaricata dal giro di GitHub, e scrive le copertine dei volumi.
 *
 *   {"manga_id": 12, "html": "…", "prova": false}
 *   {"manga_id": 12, "html": "…", "prova": true, "diagnosi": true}   + cosa ha visto il lettore
 *   {"manga_id": 12, "fallito": true, "motivo": "HTTP 404"}
 *
 * Una pagina che non si legge si segna (così il giro passa alla serie dopo
 * invece di riprovare la stessa ogni giorno) e si risponde 200 con `letta: false`.
 * Protetta dal segreto del cron.
 */
router.post("/copertine/pagina", richiedeSegretoCron, async (req, res) => {
  const copertine = require("../services/copertineVolumi");
  const mangaId = Number(req.body?.manga_id);
  const scrivi = req.body?.prova !== true;

  if (!Number.isInteger(mangaId) || mangaId <= 0) return res.status(400).json({ error: "manga_id mancante" });

  try {
    let motivo = req.body?.fallito === true ? String(req.body?.motivo || "fallito") : null;
    let esito = null;

    if (!motivo && typeof req.body?.html !== "string") motivo = "pagina mancante";

    if (!motivo) {
      try {
        esito = await copertine.registraPagina(pool, mangaId, req.body.html, { scrivi, diagnosi: req.body?.diagnosi === true });
      } catch (err) {
        if (err.message === "serie non trovata") return res.status(404).json({ error: err.message });

        motivo = err.message;
      }
    }

    if (motivo) {
      if (scrivi) await copertine.segnaGiro(pool, mangaId, motivo, 0);

      return res.json({ success: true, letta: false, motivo });
    }

    return res.json({ success: true, letta: true, ...esito });
  } catch (err) {
    // Una serie cancellata fra l'elenco e la scrittura: non è un errore del giro.
    if (err.code === "23503") return res.status(404).json({ error: "serie non trovata" });

    console.error("MANGA COPERTINE PAGINA ERROR:", err);

    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/manga/uscite/animeclick/stato — si può provare AnimeClick oggi?
 *
 * Lo chiede il giro quotidiano di GitHub Actions prima di scaricare le
 * pagine: se la fonte è in pausa (sette giorni di fila senza riuscirci) non
 * si bussa. Protetta dal segreto del cron.
 */
router.get("/uscite/animeclick/stato", richiedeSegretoCron, async (req, res) => {
  try {
    const fonti = require("../services/fontiStato");
    const stato = await fonti.leggi(pool, "animeclick");

    return res.json({
      tentare: fonti.puoiTentare(stato),
      in_pausa_fino: stato?.in_pausa_fino || null,
      fallimenti_di_fila: Number(stato?.fallimenti_di_fila || 0)
    });
  } catch (err) {
    console.error("MANGA USCITE ANIMECLICK STATO ERROR:", err);

    // Nel dubbio si prova: una pausa che non si legge non deve fermare il giro.
    return res.json({ tentare: true, in_pausa_fino: null, fallimenti_di_fila: 0 });
  }
});

/** Un messaggio Telegram al proprietario, se ha collegato la chat. Non fa mai fallire chi lo chiama. */
const avvisaProprietario = (testo) => require("../services/avvisoProprietario").avvisaProprietario(pool, testo);

/**
 * POST /api/manga/uscite/animeclick — il giro quotidiano, parte «ricevo».
 *
 * Le pagine di AnimeClick le scarica GitHub Actions (da Render rispondeva
 * 403) e le manda qui; si leggono con lo stesso lettore di sempre e si
 * scrivono in `uscite_manga`. Due forme:
 *
 *   {"pagine": [{"quando": null | "next-month" | "prev-month", "html": "…"}], "prova": false}
 *   {"fallito": true, "motivo": "HTTP 403"}    il giro non è riuscito a scaricare
 *
 * Risponde `fallback: true` quando AnimeClick non ha dato niente di
 * utilizzabile: chi chiama allora lancia la ricerca di Fumettologica.
 * Sette fallimenti di fila mettono la fonte in pausa per due settimane (e
 * mandano un messaggio Telegram al proprietario); un tentativo riuscito
 * azzera il conto. Protetta dal segreto del cron.
 */
router.post("/uscite/animeclick", richiedeSegretoCron, async (req, res) => {
  const fonti = require("../services/fontiStato");
  const scrivi = req.body?.prova !== true;
  const pagine = Array.isArray(req.body?.pagine) ? req.body.pagine : [];

  try {
    let motivo = req.body?.fallito === true ? String(req.body?.motivo || "fallito") : null;
    let esito = null;

    // Una pagina senza il separatore dei giorni non è il calendario: è la pagina
    // della verifica anti-bot, o un errore con faccia di pagina.
    const valide = pagine.filter(
      (p) => typeof p?.html === "string" && p.html.includes("date-separator") && [null, "next-month", "prev-month"].includes(p.quando ?? null)
    );

    if (!motivo && !valide.some((p) => (p.quando ?? null) === null)) {
      motivo = "la pagina del mese non è il calendario";
    }

    if (!motivo) {
      try {
        esito = await require("../services/usciteManga").registraDaPagine(
          pool,
          valide.map((p) => ({ quando: p.quando ?? null, html: p.html })),
          { scrivi }
        );

        if (esito.lette === 0) motivo = "nessuna uscita letta dalle pagine";
      } catch (err) {
        motivo = `lettura fallita: ${err.message}`;
      }
    }

    if (motivo) {
      const stato = scrivi ? await fonti.segnaFallito(pool, "animeclick", motivo) : null;

      if (stato?.appenaInPausa) {
        await avvisaProprietario(
          `⚠️ AnimeClick non si riesce a leggere da ${stato.fallimenti_di_fila} giorni di fila. ` +
            `Smetto di provare per ${fonti.PAUSA_GIORNI} giorni e uso solo Fumettologica; poi riprovo. ` +
            `Ultimo errore: ${motivo}`
        );
      }

      console.log(`📚 Calendario manga: AnimeClick non letto (${motivo}) — si ripiega su Fumettologica`);

      return res.json({
        success: false,
        fallback: true,
        motivo,
        fallimenti_di_fila: stato?.fallimenti_di_fila ?? null,
        in_pausa_fino: stato?.in_pausa_fino || null
      });
    }

    const eraInErrore = scrivi ? await fonti.segnaRiuscito(pool, "animeclick") : 0;

    console.log(
      `📚 Calendario manga (da GitHub): ${esito.lette} uscite lette (${esito.meseScorso} dal mese scorso), ` +
        `${esito.scritte} nuove o cambiate${scrivi ? "" : " — prova a vuoto"}`
    );

    return res.json({ success: true, fallback: false, ...esito, dopo_fallimenti: eraInErrore });
  } catch (err) {
    console.error("MANGA USCITE ANIMECLICK ERROR:", err);

    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/manga/uscite/cerca — la ricerca del 7: cosa è uscito delle
 * serie in corso dall'8 del mese scorso all'8 di questo, scritto in
 * `uscite_manga` solo se trovato (vedi `services/cercaUscite.js`).
 * Protetta dal segreto del cron.
 *
 *   {"prova": true}          cerca e racconta, ma non scrive
 *   {"oggi": "2026-11-07"}   per le prove: finge un altro giorno
 *   {"settimana": true}      invece del mese, le due settimane intorno a oggi
 *                            (il giro che tiene la home aggiornata)
 */
router.post("/uscite/cerca", richiedeSegretoCron, async (req, res) => {
  const prova = req.body?.prova === true;
  const oggi = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.oggi || "") ? req.body.oggi : null;

  try {
    const cerca = require("../services/cercaUscite");
    const esito = req.body?.settimana === true
      ? await cerca.cercaUsciteSettimana(pool, { prova, oggi })
      : await cerca.cercaUsciteDelMese(pool, { prova, oggi });

    console.log(
      `📚 Ricerca uscite (${esito.periodo.dopo} → ${esito.periodo.fino}${prova ? ", a vuoto" : ""}): ` +
        `${esito.trovate} trovate su ${esito.serie} serie in corso, ${esito.scritte} scritte` +
        (esito.errori ? ` — ${esito.errori} errori` : "")
    );

    return res.json({ success: true, ...esito });
  } catch (err) {
    console.error("MANGA CERCA USCITE ERROR:", err);

    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/manga/uscite/riepilogo — il riepilogo del 10, su Telegram
 * (vedi `services/riepilogoUscite.js`). Protetta dal segreto del cron.
 *
 *   {"prova": true}          dice cosa manderebbe senza mandarlo
 *   {"oggi": "2026-11-10"}   per le prove: finge un altro giorno
 */
router.post("/uscite/riepilogo", richiedeSegretoCron, async (req, res) => {
  const prova = req.body?.prova === true;
  const oggi = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.oggi || "") ? req.body.oggi : null;

  try {
    const esito = await require("../services/riepilogoUscite").riepilogaMese(pool, { prova, oggi });

    console.log(
      `📚 Riepilogo uscite (${esito.periodo.dopo} → ${esito.periodo.fino}${prova ? ", a vuoto" : ""}): ` +
        `${esito.daRecuperare} da recuperare, ${esito.inviati} messaggi a ${esito.persone} persone` +
        (esito.falliti ? ` — ${esito.falliti} falliti` : "")
    );

    return res.json({ success: true, ...esito });
  } catch (err) {
    console.error("MANGA RIEPILOGO ERROR:", err);

    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/manga/uscite/domani — «domani esce il vol. 12», come notifica push
 * (vedi `services/avvisiVolumi.js`). Protetta dal segreto del cron.
 *
 *   {"prova": true}          dice cosa manderebbe senza mandarlo
 *   {"oggi": "2026-11-26"}   per le prove: finge un altro giorno
 *
 * Risponde 200 anche col push spento o senza uscite: non avere niente da dire
 * è il caso normale, non un guasto.
 */
router.post("/uscite/domani", richiedeSegretoCron, async (req, res) => {
  const prova = req.body?.prova === true;
  const oggi = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.oggi || "") ? req.body.oggi : null;

  try {
    const esito = await require("../services/avvisiVolumi").avvisaVolumi(pool, { prova, oggi });

    console.log(
      esito.spento
        ? "📚 Avviso volumi: push spento"
        : `📚 Avviso volumi (${esito.domani}${prova ? ", a vuoto" : ""}): ${esito.volumi} volumi, ` +
            `${esito.inviati} notifiche a ${esito.persone} persone` +
            (esito.falliti ? ` — ${esito.falliti} falliti` : "")
    );

    return res.json({ success: true, ...esito });
  } catch (err) {
    // 42P01: la migrazione 037 non è ancora stata eseguita. Non è un guasto del giro.
    if (err.code === "42P01") return res.json({ success: true, errore: "migrazione 037 non eseguita" });

    console.error("MANGA AVVISO VOLUMI ERROR:", err);

    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/manga/:id/acquisto — un volume comprato, registrato dal sito.
 * Body: { volumi?: number[], prezzo?: number (totale), data?: "AAAA-MM-GG" }
 * Stesse regole del bot di Telegram: vedi `services/acquisti.js`.
 */
router.post("/:id/acquisto", richiediBiblioteca, async (req, res) => {
  const { registraAcquisto, AcquistoNonValido } = require("../services/acquisti");

  try {
    const esito = await registraAcquisto(pool, {
      mangaId: Number(req.params.id),
      volumi: Array.isArray(req.body?.volumi) ? req.body.volumi : null,
      prezzo: req.body?.prezzo ?? null,
      data: req.body?.data ?? null,
      senzaDoppioni: req.body?.senzaDoppioni === true
    });

    return res.json(esito);
  } catch (err) {
    if (err instanceof AcquistoNonValido) return res.status(400).json({ error: err.message });

    console.error("❌ ACQUISTO ERROR:", err);
    return res.status(500).json({ error: "Errore server" });
  }
});

/** POST /api/manga/acquisti/annulla — Body: { ids: number[] } */
router.post("/acquisti/annulla", richiediBiblioteca, async (req, res) => {
  const { annullaAcquisti, AcquistoNonValido } = require("../services/acquisti");

  try {
    return res.json(await annullaAcquisti(pool, req.body?.ids));
  } catch (err) {
    if (err instanceof AcquistoNonValido) return res.status(400).json({ error: err.message });

    console.error("❌ ANNULLA ACQUISTO ERROR:", err);
    return res.status(500).json({ error: "Errore server" });
  }
});

router.get("/riepilogo", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM v_collezione_riepilogo ORDER BY "Titolo"`
    );
    return res.json(rows);
  } catch (err) {
    console.error("❌ GET RIEPILOGO ERROR:", err);
    return res.status(500).json({ error: "Errore server" });
  }
});

// Numeri per la dashboard: il totale sempre sott'occhio.
router.get("/statistiche", async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        COUNT(*)::int                                   AS serie,
        COALESCE(SUM("VolumiPosseduti"), 0)::int        AS volumi,
        ROUND(COALESCE(SUM(spesa_stimata), 0), 2)       AS valore_collezione,
        -- prezzo_volume è double precision nella vista, e ROUND(x, 2)
        -- esiste solo per numeric: senza il cast l'intera richiesta va in errore.
        ROUND(COALESCE(AVG(prezzo_volume), 0)::numeric, 2) AS prezzo_medio_volume,
        COUNT(*) FILTER (WHERE "StatoSerie" = 'conclusa')::int  AS serie_concluse,
        -- «In corso» = esce ancora E la seguiamo: una serie smessa (026)
        -- esce ancora, ma non è più una cosa da tenere d'occhio.
        COUNT(*) FILTER (WHERE "StatoSerie" = 'in_corso' AND smessa.il IS NULL)::int AS serie_in_corso,
        COUNT(*) FILTER (WHERE smessa.il IS NOT NULL)::int      AS serie_smesse,
        COUNT(*) FILTER (WHERE completamento_pct = 100)::int    AS serie_complete,
        COUNT(*) FILTER (WHERE scheda_incompleta)::int          AS schede_incomplete,
        COUNT(*) FILTER (WHERE trama_mancante)::int             AS trame_mancanti
      FROM v_collezione_riepilogo r
      -- La vista è del 009 e non ha la colonna: si prende da "Manga"
      -- invece di ricrearla (DROP VIEW + CREATE per una colonna sola).
      LEFT JOIN LATERAL (SELECT m."SmessaIl" AS il FROM "Manga" m WHERE m."ID" = r."ID") smessa ON TRUE
    `);

    return res.json(rows[0]);
  } catch (err) {
    console.error("❌ GET STATISTICHE ERROR:", err);
    return res.status(500).json({ error: "Errore server" });
  }
});

module.exports = router;
