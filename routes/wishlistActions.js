const express = require("express");
const router = express.Router();
const pool = require("../db");
const { richiediBiblioteca } = require("../services/biblioteca");
const { prossimoIdManga } = require("../services/idManga");
const { oggiInItalia } = require("../services/usciteManga");
const { scriviAcquisti } = require("../services/acquisti");
 
// POST /api/wishlist-actions/purchase/:id
// Spostare un desiderio in collezione è a tutti gli effetti scrivere
// in biblioteca: vale la regola di casa.
router.post("/purchase/:id", richiediBiblioteca, async (req, res) => {
  let client;

  try {
    // Dentro il `try`, o un database che non risponde lascia la
    // richiesta appesa (Express 4 non raccoglie i rifiuti async).
    client = await pool.connect();

    const { id } = req.params;

    // Quanti volumi hai preso, e di quale edizione. Il desiderio non lo
    // sa: "Berserk" sono 42 volumi nella serie rossa e 14 nella Deluxe,
    // e chi lo compra sa quale ha in mano. Se non arriva niente vale
    // quello che valeva prima — zero volumi, nessuna edizione — così le
    // chiamate vecchie continuano a funzionare.
    const intero = (valore, ripiego) => {
      const n = Number(valore);

      return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : ripiego;
    };

    const edizione = typeof req.body?.edizione === "string" ? req.body.edizione.trim() : "";

    // Il prezzo di un volume, se chi l'ha comprato lo scrive. Diventa il
    // «Costo» della serie e il prezzo degli acquisti registrati qui sotto.
    const prezzoVolume = Number(req.body?.prezzoVolume);
    const costo = Number.isFinite(prezzoVolume) && prezzoVolume > 0 && prezzoVolume < 1000 ? Math.round(prezzoVolume * 100) / 100 : 0;

    await client.query("BEGIN");

    // ✅ recupera wishlist item
    const wishlistResult = await client.query(
      `
      SELECT *
      FROM wishlist_custom
      WHERE id = $1
      LIMIT 1
      `,
      [id]
    );

    if (wishlistResult.rows.length === 0) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        error: "Elemento wishlist non trovato"
      });
    }

    const item = wishlistResult.rows[0];

    // Due edizioni della stessa serie non sono un duplicato: sono due
    // oggetti diversi sullo scaffale, con volumi e prezzi diversi. Prima
    // il controllo guardava solo il titolo, e la seconda edizione di una
    // serie spariva dalla wishlist senza entrare in collezione.
    const duplicateCheck = await client.query(
      `
      SELECT "ID"
      FROM "Manga"
      WHERE LOWER("Titolo") = LOWER($1)
        AND LOWER(COALESCE("Edizione", '')) = LOWER($2)
      LIMIT 1
      `,
      [item.titolo || "", edizione]
    );

    if (duplicateCheck.rows.length > 0) {

      // già presente → rimuovi solo wishlist
      await client.query(
        `
        DELETE FROM wishlist_custom
        WHERE id = $1
        `,
        [id]
      );

      await client.query("COMMIT");

      return res.json({
        success: true,
        duplicated: true,
        message: "Già presente in collezione"
      });
    }

    // ✅ genera ID numerico manuale
    const nextId = await prossimoIdManga(client);

    // ✅ inserisci nella collezione
    const insertResult = await client.query(
      `
      INSERT INTO "Manga" (
        "ID",
        "Titolo",
        "Autore",
        "CoverURL",
        "Trama",
        "Genere",
        "VolumiTotali",
        "VolumiPosseduti",
        "Costo",
        "Editore",
        "Edizione",
        "DataAggiunta"
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      RETURNING *
      `,
      [
        nextId,
        item.titolo || "",
        item.autori || "",
        item.coverurl || "",
        item.trama || "",
        item.generi || "",
        intero(req.body?.volumiTotali, item.volumitotali ? Number(item.volumitotali) : 0),
        intero(req.body?.volumiPosseduti, 0),
        costo,
        // NULL e non "": una stringa vuota non è «mancante» per il resto del
        // codice. `"Editore" IS NULL` (il filtro delle schede incomplete) non la
        // vede, e `COALESCE("Editore", $x)` (l'arricchimento automatico) non la
        // riempie: le serie arrivate da qui restavano senza editore per sempre.
        null,
        // Niente voto qui: da quando i lettori sono due il voto non è più
        // una colonna della serie ma una riga di `voti`, ed è di chi lo
        // dà. Una serie appena comprata non è ancora piaciuta a nessuno.
        edizione,
        // Il giorno in cui è entrata in collezione. Prima restava vuoto: lo
        // scrivevano solo le serie create dal bot.
        oggiInItalia()
      ]
    );

    // I volumi presi sono acquisti di oggi: senza questa riga il desiderio
    // entrava in collezione ma non in «Il vostro mese».
    await scriviAcquisti(client, insertResult.rows[0].ID, insertResult.rows[0].NumeriPosseduti, costo);

    // ✅ elimina wishlist item
    await client.query(
      `
      DELETE FROM wishlist_custom
      WHERE id = $1
      `,
      [id]
    );

    await client.query("COMMIT");

    return res.json({
      success: true,
      inserted: insertResult.rows[0],
      removedWishlistId: id
    });

  } catch (err) {

    await client?.query("ROLLBACK").catch(() => {});

    console.error("PURCHASE WISHLIST ERROR:", err);

    return res.status(500).json({
      error: "Errore server durante lo spostamento da wishlist a collection",
      details: err.message
    });

  } finally {
    client?.release();
  }
});

module.exports = router;
