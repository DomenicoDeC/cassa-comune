/**
 * Cassa Comune — Versione corrente e registro aggiornamenti
 * Aggiornare questo unico file ad ogni nuova release.
 */

export const APP_VERSION = '1.0.6';

export const CHANGELOG = [
    {
        version: '1.0.6',
        date: '31/12/2026',
        changes: [
            'Torna il pulsante «Entrata Cassa»: puoi versare una somma in anticipo e quel versamento fa da credito disponibile nel regolamento. Se poi devi dare soldi a qualcuno, il credito viene usato prima e dai solo la differenza; il credito che avanza ti viene restituito nel regolamento.',
            'Nelle spese il pagatore resta sempre un partecipante, come nella 1.0.5.'
        ]
    },
    {
        version: '1.0.5',
        date: '31/12/2026',
        changes: [
            'Nelle spese il pagatore è sempre un partecipante: tolta l\'opzione «Cassa Comune» che confondeva i calcoli di chi deve soldi a chi. Di default paga chi ha dichiarato «Chi sei?» su questo dispositivo.',
            'Tolti anche i nuovi versamenti in cassa. Le vecchie spese pagate dalla cassa e i vecchi versamenti restano visibili e continuano a entrare nei calcoli come prima.'
        ]
    },
    {
        version: '1.0.4',
        date: '19/12/2026',
        changes: [
            'Nuove liste condivise dall\'app: sezione «Le mie liste» per creare, scegliere, rinominare o rimuovere casse e viaggi da questo dispositivo.',
            'Registro degli aggiornamenti («Novità») consultabile direttamente dall\'app con la versione corrente.'
        ]
    },
    {
        version: '1.0.3',
        date: '19/12/2026',
        changes: [
            'Tocco sul registro Attività apre la spesa o il versamento collegato.',
            'Testi più leggibili, etichette sulle icone dell\'header, indicatore di sincronizzazione più chiaro, layout desktop più arioso e singolare/plurale corretti.'
        ]
    },
    {
        version: '1.0.2',
        date: '19/12/2026',
        changes: [
            'Link di condivisione sicuro con identificativi non indovinabili.',
            'Sincronizzazione Firebase corretta.',
            'Registro Attività condiviso con scelta definitiva «Chi sei?».'
        ]
    },
    {
        version: '1.0.1',
        date: '2026',
        changes: [
            'Correzione link di condivisione e sincronizzazione in tempo reale.'
        ]
    },
    {
        version: '1.0.0',
        date: '2026',
        changes: [
            'Prima versione di Cassa Comune.'
        ]
    }
];
