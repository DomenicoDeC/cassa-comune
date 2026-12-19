/**
 * Cassa Comune - Firebase Realtime Sync Module
 * Sincronizzazione in tempo reale tra tutti i partecipanti
 */

import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js';
import { getDatabase, ref, set, update, onValue, get } from 'https://www.gstatic.com/firebasejs/11.6.1/firebase-database.js';
import { normalizeLogEntries } from './state.js';

const firebaseConfig = {
  apiKey: "AIzaSyCWpokbotFLAomlCDnPcIRZ59ZoFWhjzJU",
  authDomain: "cassa-comune-f24e6.firebaseapp.com",
  databaseURL: "https://cassa-comune-f24e6-default-rtdb.europe-west1.firebasedatabase.app",
  projectId: "cassa-comune-f24e6",
  storageBucket: "cassa-comune-f24e6.firebasestorage.app",
  messagingSenderId: "248792259520",
  appId: "1:248792259520:web:f006b41ed2404feaf20625"
};

const APP_URL = 'https://domenicodec.github.io/cassa-comune/';
const LANDING_URL = 'https://domenicodec.github.io/cassa-comune/landing.html';


let _app = null;
let _db = null;
let _unsubscribe = null;
const _remoteUpdatedAt = new Map();

export function getRemoteUpdatedAt(tripId) {
    return _remoteUpdatedAt.has(tripId) ? _remoteUpdatedAt.get(tripId) : null;
}

function getDb() {
    if (!_db) {
        _app = initializeApp(firebaseConfig);
        _db = getDatabase(_app);
    }
    return _db;
}

/**
 * Prepara i campi principali del viaggio (esclude `log`, che e' in sola aggiunta)
 */
function buildTripCoreUpdates(trip) {
    const participants = Array.isArray(trip.participants)
        ? trip.participants.map(p => ({
            id: String(p.id).slice(0, 80),
            name: String(p.name).trim().slice(0, 80)
        }))
        : [];

    const transactions = Array.isArray(trip.transactions)
        ? trip.transactions.map(t => {
            const clean = {
                id: String(t.id).slice(0, 80),
                type: t.type,
                description: String(t.description || '').trim().slice(0, 200),
                amount: Number(t.amount),
                date: String(t.date || new Date().toISOString().slice(0, 10)).slice(0, 32),
                payerId: String(t.payerId || '').slice(0, 80)
            };
            if (t.category) clean.category = String(t.category).slice(0, 40);
            if (t.type === 'expense') {
                clean.splitIds = Array.isArray(t.splitIds) ? t.splitIds.map(id => String(id).slice(0, 80)) : [];
            }
            if (t.originalAmount !== null && t.originalAmount !== undefined && Number.isFinite(Number(t.originalAmount))) {
                clean.originalAmount = Number(t.originalAmount);
            }
            if (t.originalCurrency) {
                clean.originalCurrency = String(t.originalCurrency).slice(0, 10);
            }
            if (t.exchangeRate !== null && t.exchangeRate !== undefined && Number.isFinite(Number(t.exchangeRate))) {
                clean.exchangeRate = Number(t.exchangeRate);
            }
            return clean;
        })
        : [];

    return {
        id: String(trip.id).slice(0, 64),
        name: String(trip.name || '').trim().slice(0, 120),
        currency: trip.currency,
        budget: (trip.budget !== null && trip.budget !== undefined && Number.isFinite(Number(trip.budget)))
            ? Number(trip.budget)
            : null,
        participants: participants.length > 0 ? participants : null,
        transactions: transactions.length > 0 ? transactions : null,
        _updatedAt: Date.now()
    };
}

/**
 * Salva i dati principali del viaggio su Firebase senza sovrascrivere il nodo `log`
 */
export async function saveTripToFirebase(trip) {
    const db = getDb();
    const updates = buildTripCoreUpdates(trip);
    await update(ref(db, `trips/${trip.id}`), updates);
    _remoteUpdatedAt.set(trip.id, updates._updatedAt);
    return updates._updatedAt;
}

/**
 * Aggiunge un singolo evento in sola aggiunta in `trips/{tripId}/log/{entry.id}`
 */
export async function pushLogEntryToFirebase(tripId, entry) {
    if (!tripId || !entry || !entry.id) return;
    const db = getDb();
    await set(ref(db, `trips/${tripId}/log/${entry.id}`), {
        id: entry.id,
        action: entry.action,
        actor: entry.actor,
        summary: entry.summary,
        timestamp: entry.timestamp
    });
}

/**
 * Sincronizza solo gli eventi locali mancanti su Firebase (append-only, senza mai sovrascrivere eventi gia' presenti)
 */
export async function pushMissingLogEntries(tripId, localLog) {
    const entries = normalizeLogEntries(localLog);
    if (!tripId || entries.length === 0) return;

    const db = getDb();
    const existingSnap = await get(ref(db, `trips/${tripId}/log`));
    const existingIds = new Set(existingSnap.exists() ? Object.keys(existingSnap.val() || {}) : []);

    const missing = entries.filter(e => !existingIds.has(e.id));
    await Promise.all(missing.map(entry => pushLogEntryToFirebase(tripId, entry)));
}

function normalizeTripData(data) {
    if (!data || typeof data !== 'object') return data;
    if (typeof data.id === 'string' && typeof data._updatedAt === 'number' && Number.isFinite(data._updatedAt)) {
        _remoteUpdatedAt.set(data.id, data._updatedAt);
    }
    delete data._updatedAt;
    data.budget = (data.budget !== undefined && data.budget !== null) ? Number(data.budget) : null;
    data.participants = Array.isArray(data.participants) ? data.participants : [];
    data.transactions = Array.isArray(data.transactions) ? data.transactions.map(t => {
        if (t && t.type === 'expense' && !Array.isArray(t.splitIds)) {
            return { ...t, splitIds: [] };
        }
        return t;
    }) : [];
    data.log = normalizeLogEntries(data.log);
    return data;
}

/**
 * Carica il viaggio da Firebase dato il tripId
 */
export async function loadTripFromFirebase(tripId) {
    const db = getDb();
    const snapshot = await get(ref(db, `trips/${tripId}`));
    if (!snapshot.exists()) throw new Error('Viaggio non trovato nel cloud. Assicurati che il link sia corretto.');
    return normalizeTripData(snapshot.val());
}

/**
 * Ascolta aggiornamenti in tempo reale su un viaggio.
 * Il callback riceve i nuovi dati ogni volta che cambiano.
 * Restituisce la funzione per de-registrare il listener.
 */
export function listenToTrip(tripId, callback, onError = null) {
    // Cancella listener precedente se esiste
    if (_unsubscribe) {
        _unsubscribe();
        _unsubscribe = null;
    }

    const db = getDb();
    const tripRef = ref(db, `trips/${tripId}`);
    let firstCall = true;

    const unsub = onValue(tripRef, (snapshot) => {
        if (firstCall) {
            // Prima chiamata = stato iniziale, già caricato → ignora
            firstCall = false;
            return;
        }
        if (snapshot.exists()) {
            callback(normalizeTripData(snapshot.val()));
        }
    }, (error) => {
        if (onError) onError(error);
    });

    _unsubscribe = unsub;
    return unsub;
}

/**
 * Ferma il listener in tempo reale
 */
export function stopListening() {
    if (_unsubscribe) {
        _unsubscribe();
        _unsubscribe = null;
    }
}

/**
 * Genera il link di invito pubblico per un viaggio
 */
export function getInviteLink(tripId) {
    return `${LANDING_URL}?trip=${tripId}`;
}

/**
 * Genera URL QR Code
 */
export function generateQRCodeUrl(link) {
    return `https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(link)}&bgcolor=1a2030&color=ffffff&margin=10`;
}

/**
 * Legge il tripId dal parametro ?trip= nell'URL
 */
export function getTripIdFromUrl() {
    return new URLSearchParams(window.location.search).get('trip');
}
