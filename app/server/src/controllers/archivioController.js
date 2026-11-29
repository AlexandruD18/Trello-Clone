const { sequelize, Board, List, Card } = require('../models');
const {
    posizionePerIndice,
    bloccaContenitori,
    transazioneConRiprova,
} = require('../services/posizioni');
const { riepiloghiCard } = require('../services/riepilogoCard');
const { notificaBoard } = require('../socket/eventi');

// Il middleware con ancheArchiviata salta il controllo su tutta la catena: qui si
// verifica a mano che ciò che sta sopra (board, lista) sia attivo.

// Liste archiviate e card archiviate (anche quelle dentro liste archiviate) di una board.
const getArchiviati = async (req, res) => {
    try {
        const liste = await List.findAll({
            where: { boardId: req.board.id },
            order: [['updatedAt', 'DESC']],
        });
        const card = await riepiloghiCard(
            { listId: liste.map((l) => l.id), isArchived: true },
            { order: [['updatedAt', 'DESC']] }
        );
        res.json({
            lists: liste.filter((l) => l.isArchived),
            cards: card,
        });
    } catch (error) {
        console.error('Get archived error:', error);
        res.status(500).json({ error: 'Archivio non disponibile' });
    }
};

// Risposta comune: 409 se i deadlock non si risolvono, 500 per il resto.
const rispondiErrore = (res, error, messaggio) => {
    if (error.status === 409) return res.status(409).json({ error: error.message });
    console.error(`${messaggio}:`, error);
    return res.status(500).json({ error: messaggio });
};

const BOARD_ARCHIVIATA = 'Ripristina prima la board';

const restoreList = async (req, res) => {
    try {
        const esito = await transazioneConRiprova(sequelize, async (transaction) => {
            // Si ricontrolla la riga bloccata: la board può essere stata archiviata
            // dopo il controllo del middleware.
            const [board] = await bloccaContenitori(Board, [req.board.id], transaction);
            if (!board || board.isArchived) return { stato: 400, errore: BOARD_ARCHIVIATA };
            const lista = await List.findByPk(req.params.id, { transaction });
            if (!lista) return { stato: 404, errore: 'Lista non trovata' };
            if (!lista.isArchived) return { lista };
            // Torna in fondo alla board.
            const { posizione } = await posizionePerIndice({
                modello: List,
                dove: { boardId: board.id, isArchived: false },
                indice: Number.MAX_SAFE_INTEGER,
                transaction,
            });
            await lista.update({ isArchived: false, position: posizione }, { transaction });
            return { lista };
        });
        if (esito.errore) return res.status(esito.stato).json({ error: esito.errore });

        notificaBoard(req, req.board.id, 'board:refresh');
        res.json(esito.lista);
    } catch (error) {
        rispondiErrore(res, error, 'Ripristino della lista non riuscito');
    }
};

const restoreCard = async (req, res) => {
    try {
        const esito = await transazioneConRiprova(sequelize, async (transaction) => {
            // Stesso ordine di restoreList e moveList: prima la board, poi la lista.
            const [board] = await bloccaContenitori(Board, [req.board.id], transaction);
            if (!board || board.isArchived) return { stato: 400, errore: BOARD_ARCHIVIATA };
            const card = await Card.findByPk(req.params.id, { transaction });
            if (!card) return { stato: 404, errore: 'Card non trovata' };
            const [lista] = await bloccaContenitori(List, [card.listId], transaction);
            if (!lista) return { stato: 404, errore: 'Lista non trovata' };
            if (lista.isArchived) {
                return {
                    stato: 400,
                    errore: 'La lista di questa card è archiviata: ripristina prima la lista',
                };
            }
            if (!card.isArchived) return { card };
            // Torna in fondo alla sua lista.
            const { posizione } = await posizionePerIndice({
                modello: Card,
                dove: { listId: lista.id, isArchived: false },
                indice: Number.MAX_SAFE_INTEGER,
                transaction,
            });
            await card.update({ isArchived: false, position: posizione }, { transaction });
            return { card };
        });
        if (esito.errore) return res.status(esito.stato).json({ error: esito.errore });

        notificaBoard(req, req.board.id, 'board:refresh');
        res.json(esito.card);
    } catch (error) {
        rispondiErrore(res, error, 'Ripristino della card non riuscito');
    }
};

module.exports = { getArchiviati, restoreList, restoreCard };
