import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import { api, registraUtente } from './helpers.js';

const require = createRequire(import.meta.url);
const { BoardMember, Board, List, Card } = require('../src/models');

const prepara = async () => {
    const anna = await registraUtente('Anna');
    const board = (
        await api()
            .post('/api/boards')
            .set(anna.auth)
            .send({ name: 'Archivio', workspaceId: anna.workspace.id })
    ).body;
    const lista = (
        await api().post('/api/lists').set(anna.auth).send({ name: 'L', boardId: board.id })
    ).body;
    const altra = (
        await api().post('/api/lists').set(anna.auth).send({ name: 'Altra', boardId: board.id })
    ).body;
    const card = (
        await api().post('/api/cards').set(anna.auth).send({ title: 'C', listId: lista.id })
    ).body;
    await api().post('/api/cards').set(anna.auth).send({ title: 'Resta', listId: lista.id });
    return { anna, board, lista, altra, card };
};

const titoli = async (utente, board, nomeLista) => {
    const res = await api().get(`/api/boards/${board.id}`).set(utente.auth);
    const lista = res.body.lists.find((l) => l.name === nomeLista);
    return lista ? lista.cards.map((c) => c.title) : null;
};

describe('ripristino di liste e card', () => {
    it('una card archiviata compare nell’archivio e torna in fondo alla lista', async () => {
        const { anna, board, card } = await prepara();
        await api().delete(`/api/cards/${card.id}`).set(anna.auth);
        expect(await titoli(anna, board, 'L')).toEqual(['Resta']);

        const archivio = await api().get(`/api/boards/${board.id}/archiviati`).set(anna.auth);
        expect(archivio.body.cards.map((c) => c.id)).toContain(card.id);

        const res = await api().post(`/api/cards/${card.id}/restore`).set(anna.auth);
        expect(res.status).toBe(200);
        expect(await titoli(anna, board, 'L')).toEqual(['Resta', 'C']);

        // Dopo il ripristino si modifica di nuovo.
        const modifica = await api()
            .put(`/api/cards/${card.id}`)
            .set(anna.auth)
            .send({ title: 'Di nuovo attiva' });
        expect(modifica.status).toBe(200);
    });

    it('una lista archiviata torna in fondo alla board con le sue card', async () => {
        const { anna, board, lista } = await prepara();
        await api().delete(`/api/lists/${lista.id}`).set(anna.auth);
        expect(await titoli(anna, board, 'L')).toBeNull();

        const archivio = await api().get(`/api/boards/${board.id}/archiviati`).set(anna.auth);
        expect(archivio.body.lists.map((l) => l.id)).toEqual([lista.id]);

        expect((await api().post(`/api/lists/${lista.id}/restore`).set(anna.auth)).status).toBe(
            200
        );
        const res = await api().get(`/api/boards/${board.id}`).set(anna.auth);
        expect(res.body.lists.map((l) => l.name)).toEqual(['Altra', 'L']);
        expect(await titoli(anna, board, 'L')).toEqual(['C', 'Resta']);
    });

    it('non ripristina una card se la sua lista o la board sono archiviate', async () => {
        const { anna, board, lista, card } = await prepara();
        await api().delete(`/api/cards/${card.id}`).set(anna.auth);
        await api().delete(`/api/lists/${lista.id}`).set(anna.auth);

        const conListaArchiviata = await api().post(`/api/cards/${card.id}/restore`).set(anna.auth);
        expect(conListaArchiviata.status).toBe(400);
        expect(conListaArchiviata.body.error).toContain('ripristina prima la lista');

        await api().post(`/api/lists/${lista.id}/restore`).set(anna.auth);
        await api().delete(`/api/boards/${board.id}`).set(anna.auth);
        const conBoardArchiviata = await api().post(`/api/cards/${card.id}/restore`).set(anna.auth);
        expect(conBoardArchiviata.status).toBe(400);
        expect((await api().post(`/api/lists/${lista.id}/restore`).set(anna.auth)).status).toBe(
            400
        );
    });

    // La board viene archiviata tra il controllo del middleware e la transazione:
    // il middleware la vede ancora attiva, il controller deve accorgersene.
    it.each(['lista', 'card'])(
        'non ripristina una %s se la board è stata archiviata nel frattempo',
        async (tipo) => {
            const { anna, board, lista, card } = await prepara();
            const id = tipo === 'lista' ? lista.id : card.id;
            const percorso = tipo === 'lista' ? 'lists' : 'cards';
            await api().delete(`/api/${percorso}/${id}`).set(anna.auth);
            const attiva = await Board.findByPk(board.id);
            await api().delete(`/api/boards/${board.id}`).set(anna.auth);

            const spia = vi.spyOn(Board, 'findByPk').mockResolvedValueOnce(attiva);
            try {
                const res = await api().post(`/api/${percorso}/${id}/restore`).set(anna.auth);
                expect(res.status).toBe(400);
                expect(res.body.error).toBe('Ripristina prima la board');
            } finally {
                spia.mockRestore();
            }
            const modello = tipo === 'lista' ? List : Card;
            expect((await modello.findByPk(id)).isArchived).toBe(true);
        }
    );

    it('risponde 404 a una card o lista inesistente', async () => {
        const { anna } = await prepara();
        const finto = '00000000-0000-4000-8000-000000000000';
        expect((await api().post(`/api/cards/${finto}/restore`).set(anna.auth)).status).toBe(404);
        expect((await api().post(`/api/lists/${finto}/restore`).set(anna.auth)).status).toBe(404);
    });

    it('ripristinare serve almeno il ruolo member', async () => {
        const { anna, board, card } = await prepara();
        await api().delete(`/api/cards/${card.id}`).set(anna.auth);
        const viewer = await registraUtente('Viewer');
        await BoardMember.create({ boardId: board.id, userId: viewer.user.id, role: 'viewer' });
        const estraneo = await registraUtente('Estraneo');

        expect((await api().post(`/api/cards/${card.id}/restore`).set(viewer.auth)).status).toBe(
            403
        );
        expect((await api().post(`/api/cards/${card.id}/restore`).set(estraneo.auth)).status).toBe(
            403
        );
        expect(
            (await api().get(`/api/boards/${board.id}/archiviati`).set(estraneo.auth)).status
        ).toBe(403);
        expect(
            (await api().get(`/api/boards/${board.id}/archiviati`).set(viewer.auth)).status
        ).toBe(200);
    });
});
