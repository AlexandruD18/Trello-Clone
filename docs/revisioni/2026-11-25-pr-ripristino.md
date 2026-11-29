# Revisione di sicurezza: PR #55, ripristino di liste e card (issue #52)

- **Branch:** `fix/52-ripristino` (commit `0238d1a`), confrontato con `origin/main`
- **File:** `app/server/src/controllers/archivioController.js` (nuovo), `app/server/src/routes/{boards,lists,cards}.js`, `app/server/test/ripristino.test.js`
- **Revisione:** indipendente, solo lettura del codice e prove su un database dedicato (`trello_test_rev3`)

## Cosa ho verificato

| Verifica | Risultato |
|---|---|
| Suite completa (`DB_NAME=trello_test_rev3 npm test`) | 10 file, 69 test passati, 1 saltato |
| Card ripristinata con la lista archiviata | 400, card resta archiviata |
| Card o lista ripristinata con la board archiviata (controllo a riposo) | 400 |
| Viewer ed estranei sulle route di ripristino | 403 |
| Estraneo su `GET /api/boards/:id/archiviati` | 403 |
| Id di una card passato a `/api/lists/:id/restore`, card inesistente | 404, 404 |
| Dieci ripristini contemporanei nella stessa lista | tutti 200, 11 posizioni distinte su 11 |
| Archivio di una board senza liste | 200, `{"lists":[],"cards":[]}` |
| Email nei dati di `getArchiviati` | assenti: i membri hanno solo `id`, `name`, `avatar` |
| Card di altre board in `getArchiviati` | escluse: il filtro usa solo le liste della board |
| Board archiviata mentre è in corso un ripristino di lista | **la lista viene ripristinata** (vedi problema 1) |
| Board archiviata mentre è in corso un ripristino di card | **la card viene ripristinata** (vedi problema 2) |
| Lista archiviata mentre è in corso un ripristino di card | 400: il lock sulla lista protegge |

Le race le ho riprodotte in modo deterministico: una transazione separata tiene il lock sulla riga (board o lista), parte la richiesta di ripristino, poi la stessa transazione archivia la board e fa commit. Lo script è fuori dal progetto, nella scratchpad della sessione.

## Problemi

### 1. Da correggere: il ripristino di una lista non ricontrolla la board dopo averla bloccata

- **Dove:** `app/server/src/controllers/archivioController.js:36-40`
- **Scenario:** `restoreList` controlla `req.board.isArchived` sul valore letto dal middleware, fuori dalla transazione. Poi blocca la board con `bloccaContenitori` ma ignora la riga che riceve. Se un admin archivia la board tra il middleware e il lock, la lista torna attiva dentro una board archiviata. Riprodotto: risposta 200, lista `isArchived = false`, board `isArchived = true`.
- **Impatto:** una scrittura arriva su una board che dovrebbe essere in sola lettura. Il danno è limitato: serve il ruolo member, la finestra è stretta e la modifica è un ripristino che l'utente poteva fare un attimo prima. Però è proprio l'invariante che `ancheArchiviata` chiede al controller di garantire a mano.
- **Correzione:** usare la riga bloccata e decidere dentro la transazione.

```js
const [board] = await bloccaContenitori(Board, [req.board.id], transaction);
if (!board || board.isArchived) return { errore: 'Ripristina prima la board' };
```

Il controllo prima della transazione può restare come risposta rapida, ma quello che vale è questo.

### 2. Da correggere: il ripristino di una card non blocca la board

- **Dove:** `app/server/src/controllers/archivioController.js:63-69`
- **Scenario:** `restoreCard` blocca solo la lista. Lo stato della board arriva dal middleware, quindi un'archiviazione della board che parte in contemporanea non viene vista. Riprodotto: risposta 200, card attiva in una board archiviata.
- **Impatto:** lo stesso del problema 1.
- **Correzione:** bloccare la board e poi la lista, in quest'ordine (lo stesso ordine di `restoreList` e `moveList`; `moveCard` e `createCard` bloccano solo liste, quindi non si formano cicli), e ricontrollare entrambe.

```js
const card = await Card.findByPk(req.params.id, { transaction });
if (!card) return { stato: 404, errore: 'Card non trovata' };
const [board] = await bloccaContenitori(Board, [req.board.id], transaction);
if (!board || board.isArchived) return { stato: 400, errore: 'Ripristina prima la board' };
const [lista] = await bloccaContenitori(List, [card.listId], transaction);
```

Va aggiunto un test che archivia la board in parallelo (per esempio tenendo il lock con una transazione del test, come ho fatto nello script) per i due ripristini.

### 3. Suggerimento: il 409 per troppi conflitti diventa 500

- **Dove:** `app/server/src/controllers/archivioController.js:55-58` e `89-92`
- **Scenario:** dopo tre deadlock `transazioneConRiprova` lancia `ConflittoConcorrenza` con `status = 409`. Gli altri controller (`createList`, `moveList`, `createCard`, `moveCard`) lo girano al client come 409 "riprova"; qui finisce nel ramo generico e diventa 500.
- **Correzione:** stesso ramo degli altri controller, `if (error.status === 409) return res.status(409).json({ error: error.message });`.

### 4. Suggerimento: elemento sparito tra il middleware e la transazione

- **Dove:** `app/server/src/controllers/archivioController.js:41-42` e `67-68`
- **Scenario:** se `List.findByPk` o `Card.findByPk` restituiscono `null`, si legge `.isArchived` o `.listId` di `null`, quindi TypeError e 500. Oggi non vedo cancellazioni definitive che lo rendano raggiungibile, ma basta un controllo con 404 (come in `moveList` e `moveCard`) per non dipendere da questo.

### 5. Suggerimento: l'archivio non ha un limite

- **Dove:** `app/server/src/controllers/archivioController.js:14-31`
- **Scenario:** `getArchiviati` restituisce tutte le liste archiviate e tutte le card archiviate della board, con conteggi in sottoquery e include di membri ed etichette. Un viewer può chiederlo ripetutamente su una board con migliaia di card archiviate. L'impatto è basso, perché serve accesso alla board, ma l'archivio cresce e non si svuota mai.
- **Correzione:** un `limit` (per esempio 100) con paginazione per data, oppure almeno un tetto fisso documentato nella risposta.

## Cose fatte bene

- Le route usano `ancheArchiviata` solo dove serve e con il ruolo member; lettura dell'archivio aperta ai viewer, coerente con il resto.
- Il controllo sulla lista in `restoreCard` sta dentro la transazione, sulla riga bloccata: la race con l'archiviazione della lista è chiusa.
- Le posizioni le calcola il server con i fratelli bloccati: dieci ripristini paralleli non producono duplicati.
- `getArchiviati` filtra per le liste della board, quindi non espone card di altre board, e riusa `riepiloghiCard` senza email dei membri.
- La notifica è un `board:refresh` senza dati, inviato solo dopo il commit.

## Esito

Esito: da correggere

I problemi 1 e 2 vanno chiusi prima del merge: la correzione è piccola e rende reale la garanzia che il commento in `permessi.js` chiede al controller. Gli altri tre sono suggerimenti.

## Seconda verifica (29/11/2026)

Commit verificati: `5de9db0` (fix: ripristino che ricontrolla la board bloccata; 409 e 404 coerenti) e `8e5e74b` (merge di `main` con la sessione in cookie, #54). Dopo il merge, il diff con `main` tocca solo i file del ripristino e questo rapporto.

| Punto | Stato | Come l'ho verificato |
|---|---|---|
| 1. `restoreList` e board archiviata nel frattempo | Corretto | `archivioController.js:48-49` ricontrolla `isArchived` sulla riga bloccata. Race riprodotta di nuovo: ora 400, la lista resta archiviata. |
| 2. `restoreCard` e board archiviata nel frattempo | Corretto | `archivioController.js:76-80` blocca prima la board e poi la lista. Race riprodotta: 400, la card resta archiviata. |
| 3. 409 diventato 500 | Corretto | `rispondiErrore` (`archivioController.js:35-39`) gira `ConflittoConcorrenza` come 409, come gli altri controller. |
| 4. Elemento sparito durante il ripristino | Corretto | 404 per card e lista mancanti (righe 51, 79, 81). Con un id inesistente entrambe le route rispondono 404. |
| 5. Archivio senza limite | Aperto, resta un suggerimento | Nessuna modifica, come concordato. |

Altri controlli:

- **Ordine dei lock.** Board e poi lista in `restoreCard` e `restoreList`. Nel codice nessun percorso blocca una lista e poi una board: `createList` e `moveList` bloccano solo la board, `createCard` e `moveCard` solo liste. Quindi non si aggiungono deadlock. Nel mio script ho ottenuto un deadlock solo con una transazione di prova che bloccava nell'ordine inverso (lista, poi board), cosa che l'app non fa. MySQL ha interrotto la transazione di prova e il ripristino è andato avanti.
- **Test nuovi.** Il test con `vi.spyOn(Board, 'findByPk')` fa vedere al middleware la board ancora attiva. Il lock in `bloccaContenitori` usa `findAll`, quindi resta reale. Il test simula proprio la finestra del problema e fallirebbe con il codice precedente.
- **Regressioni dopo il merge della #54.** Le route di ripristino passano da `authenticate` a cookie e dal controllo dell'origine sulle richieste che modificano dati. Lo script, adattato al cookie di sessione, conferma gli altri casi: lista archiviata durante il ripristino di una card (400), dieci ripristini paralleli con posizioni tutte distinte, archivio di una board vuota (200), nessuna email nell'archivio.
- **Suite.** `DB_NAME=trello_test_rev3 npm test`: 11 file, 83 test passati, 1 saltato.

Esito: approvata
