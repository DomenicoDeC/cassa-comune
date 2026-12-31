/**
 * Cassa Comune UI Controller
 */

import { 
    state, 
    initTrip, 
    updateTripSettings, 
    addParticipant, 
    deleteParticipant,
    addTransaction, 
    deleteTransaction, 
    updateTransaction,
    addLogEntry,
    mergeLogEntries,
    normalizeLogEntries,
    resolveTransactionForLogEntry,
    getPotStats, 
    getTotalSpent, 
    getParticipantBalances, 
    calculateTransfers, 
    getCategorySpending,
    getTransaction
} from './state.js';

import { 
    saveTripToStorage, 
    exportTripAsJSON, 
    importTripFromJSON,
    getAllTripsList,
    getTripEntry,
    upsertTripInRegistry,
    isTripCloudLinked,
    setTripSyncStatus,
    switchActiveTrip,
    renameTripInRegistry,
    removeTripFromDevice
} from './storage.js';
import { renderCategoryChart } from './charts.js';
import { saveTripToFirebase, pushLogEntryToFirebase, pushMissingLogEntries, loadTripFromFirebase, listenToTrip, stopListening, getInviteLink, generateQRCodeUrl, getTripIdFromUrl, getRemoteUpdatedAt } from './sync.js';
import { APP_VERSION, CHANGELOG } from './changelog.js';

// --- SYNC STATE ---
const SYNC_TRIP_KEY = 'cassa_comune_sync_trip';
const ACTOR_KEY_PREFIX = 'cassa_comune_actor_';
let _syncActive = false;   // il viaggio corrente è connesso a Firebase
let _pushInProgress = false; // stiamo mandando dati → ignora il listener
let _pendingPush = false;
let _pendingLogQueue = []; // array of { tripId, entry }

// --- DECLARED ACTOR IDENTITY (IRREVERSIBLE PER TRIP ON THIS DEVICE) ---
function getActorStorageKey(tripId = state.trip.id) {
    return `${ACTOR_KEY_PREFIX}${tripId}`;
}

function getStoredActor(tripId = state.trip.id) {
    if (!tripId) return null;
    try {
        const raw = localStorage.getItem(getActorStorageKey(tripId));
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.name === 'string' && parsed.name.trim().length > 0) {
            return {
                participantId: parsed.participantId || null,
                name: parsed.name.trim()
            };
        }
    } catch (e) {
        console.warn('Errore lettura identita locale:', e);
    }
    return null;
}

function lockActorIdentity(actor, tripId = state.trip.id) {
    if (!tripId || getStoredActor(tripId)) return getStoredActor(tripId);
    const saved = {
        participantId: actor.participantId || null,
        name: actor.name.trim().slice(0, 80)
    };
    localStorage.setItem(getActorStorageKey(tripId), JSON.stringify(saved));
    return saved;
}

let _identityResolver = null;

function resolveIdentityPrompt(result) {
    const resolver = _identityResolver;
    _identityResolver = null;
    closeModal(elements.modalIdentity);
    if (resolver) resolver(result);
}

/**
 * Restituisce l'identita dichiarata su questo dispositivo per il viaggio attivo.
 * Alla prima azione che genera un evento, chiede «Chi sei?» (scelta definitiva).
 * Ritorna { actor, createdParticipant, createdLogEntry } oppure null se annullato.
 */
function ensureActorIdentity() {
    if (!state.trip.id) return Promise.resolve(null);
    const existing = getStoredActor(state.trip.id);
    if (existing) {
        return Promise.resolve({ actor: existing, createdParticipant: false, createdLogEntry: null });
    }

    if (_identityResolver) {
        resolveIdentityPrompt(null);
    }

    // Popola l'elenco dei partecipanti esistenti
    elements.identityParticipantsList.innerHTML = '';
    const hasParticipants = state.trip.participants.length > 0;
    elements.identityExistingSection.style.display = hasParticipants ? 'flex' : 'none';
    elements.identityNewNameInput.value = '';

    if (hasParticipants) {
        state.trip.participants.forEach((p, idx) => {
            const label = document.createElement('label');
            label.className = 'identity-option';

            const radio = document.createElement('input');
            radio.type = 'radio';
            radio.name = 'identity-choice';
            radio.value = p.id;
            if (idx === 0) radio.checked = true;

            const span = document.createElement('span');
            span.textContent = p.name;

            label.appendChild(radio);
            label.appendChild(span);
            elements.identityParticipantsList.appendChild(label);
        });
        elements.identityChoiceNew.checked = false;
    } else {
        elements.identityChoiceNew.checked = true;
    }

    openModal(elements.modalIdentity);
    if (!hasParticipants) {
        setTimeout(() => elements.identityNewNameInput.focus(), 50);
    }

    return new Promise((resolve) => {
        _identityResolver = resolve;
    });
}

function recordActivity(action, summary, actor, targetId = null) {
    if (!actor || !actor.name) return null;
    return addLogEntry(action, actor.name, summary, targetId);
}

function formatCountLabel(count, singular, plural) {
    return `${count} ${count === 1 ? singular : plural}`;
}

function getParticipantNameById(id) {
    const p = state.trip.participants.find(item => item.id === id);
    return p ? p.name : 'Sconosciuto';
}

function formatActivityTimestamp(ts) {
    try {
        return new Intl.DateTimeFormat('it-IT', {
            day: '2-digit',
            month: '2-digit',
            hour: '2-digit',
            minute: '2-digit'
        }).format(new Date(ts));
    } catch {
        return new Date(ts).toLocaleString('it-IT');
    }
}

/** Invia i dati del viaggio attuale a Firebase (se sincronizzato) */
export async function syncCurrentTrip(newLogEntries = []) {
    const activeTripId = state.trip.id;
    if (!_syncActive || !activeTripId) return;
    if (Array.isArray(newLogEntries)) {
        newLogEntries.forEach(entry => {
            if (entry && entry.id) _pendingLogQueue.push({ tripId: activeTripId, entry });
        });
    } else if (newLogEntries && newLogEntries.id) {
        _pendingLogQueue.push({ tripId: activeTripId, entry: newLogEntries });
    }

    if (_pushInProgress) {
        _pendingPush = true;
        return;
    }
    _pushInProgress = true;
    try {
        do {
            _pendingPush = false;
            const currentId = state.trip.id;
            if (!_syncActive || !currentId) break;
            const savedAt = await saveTripToFirebase(state.trip);
            while (_pendingLogQueue.length > 0) {
                const item = _pendingLogQueue[0];
                await pushLogEntryToFirebase(item.tripId, item.entry);
                _pendingLogQueue.shift();
            }
            setTripSyncStatus(currentId, true, { cloudLinked: true, updatedAt: savedAt || Date.now() });
            if (state.trip.id === currentId) {
                updateSyncIndicator(true);
            }
        } while (_pendingPush || _pendingLogQueue.length > 0);
    } catch(e) {
        console.warn('Sync Firebase fallita:', e);
        if (state.trip.id) {
            setTripSyncStatus(state.trip.id, false);
        }
        updateSyncIndicator(false);
    } finally {
        _pushInProgress = false;
    }
}

/** Aggiorna il badge di sincronizzazione nell'header */
function updateSyncIndicator(online) {
    const status = document.getElementById('sync-status');
    const dot = document.getElementById('sync-dot');
    const label = document.getElementById('sync-label');
    const text = online ? 'Sincronizzato' : 'Non sincronizzato';

    if (status) {
        status.classList.toggle('sync-online', Boolean(online));
        status.classList.toggle('sync-offline', !online);
        status.title = text;
        status.setAttribute('aria-label', `Stato sincronizzazione: ${text}`);
    }
    if (dot) {
        dot.style.background = online ? '#10b981' : '#ef4444';
        dot.title = text;
    }
    if (label) {
        label.textContent = text;
    }
}

/** Avvia il listener in tempo reale per un viaggio Firebase */
function startRealtimeSync(tripId) {
    _syncActive = true;
    localStorage.setItem(SYNC_TRIP_KEY, tripId);
    setTripSyncStatus(tripId, true, { cloudLinked: true });
    updateSyncIndicator(true);
    listenToTrip(tripId, (remoteTrip) => {
        if (_pushInProgress) return; // stiamo inviando noi → ignora
        if (state.trip.id !== remoteTrip.id) return; // callback obsoleto di un'altra lista
        // Applica dati remoti preservando eventuali eventi locali non ancora propagati
        _pushInProgress = true; // blocca l'invio durante l'applicazione
        state.trip.id = remoteTrip.id;
        state.trip.name = remoteTrip.name;
        state.trip.currency = remoteTrip.currency;
        state.trip.budget = remoteTrip.budget ?? null;
        state.trip.participants = Array.isArray(remoteTrip.participants) ? remoteTrip.participants : [];
        state.trip.transactions = Array.isArray(remoteTrip.transactions) ? remoteTrip.transactions : [];
        state.trip.log = mergeLogEntries(state.trip.log, remoteTrip.log);
        const remoteTs = getRemoteUpdatedAt(remoteTrip.id) || Date.now();
        saveTripToStorage({ synced: true, cloudLinked: true, updatedAt: remoteTs });
        _pushInProgress = false;
        refreshAllViews();
        if (elements.modalLists && elements.modalLists.classList.contains('active')) {
            renderListsModal();
        }
        showToast('🔄 Aggiornamento ricevuto', 'info');
    }, (error) => {
        console.warn('Listener Firebase errore:', error);
        if (state.trip.id === tripId) {
            setTripSyncStatus(tripId, false);
            updateSyncIndicator(false);
        }
    });
}

/** Ripristina il listener in tempo reale al riavvio se il viaggio era condiviso */
export function resumeRealtimeSyncIfNeeded() {
    if (!_syncActive && state.trip.id && isTripCloudLinked(state.trip.id)) {
        startRealtimeSync(state.trip.id);
    } else if (!_syncActive) {
        updateSyncIndicator(false);
    }
}

// --- CURRENCY UTILS ---
const CURRENCY_SYMBOLS = {
    'EUR': '€',
    'USD': '$',
    'GBP': '£',
    'CHF': 'CHF'
};

function formatCurrencyForCode(amount, currencyCode = 'EUR') {
    const safeCode = CURRENCY_SYMBOLS[currencyCode] ? currencyCode : 'EUR';
    return new Intl.NumberFormat('it-IT', {
        style: 'currency',
        currency: safeCode,
        currencyDisplay: 'symbol'
    }).format(Number(amount) || 0);
}

export function formatCurrency(amount) {
    return formatCurrencyForCode(amount, state.trip.currency);
}

function formatListUpdatedAt(ts) {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return null;
    try {
        return new Intl.DateTimeFormat('it-IT', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        }).format(new Date(ts));
    } catch {
        return new Date(ts).toLocaleString('it-IT');
    }
}

// --- TOAST NOTIFICATIONS ---
export function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    
    let icon = '<i class="fa-solid fa-info-circle"></i>';
    if (type === 'success') icon = '<i class="fa-solid fa-check-circle"></i>';
    if (type === 'error') icon = '<i class="fa-solid fa-exclamation-circle"></i>';

    toast.innerHTML = `${icon} <span>${message}</span>`;
    container.appendChild(toast);

    // Fade out and remove
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(-20px)';
        toast.style.transition = 'opacity 0.4s ease, transform 0.4s ease';
        setTimeout(() => toast.remove(), 400);
    }, 3000);
}

// --- DOM ELEMENTS CACHE ---
const elements = {
    welcomeScreen: document.getElementById('welcome-screen'),
    mainScreen: document.getElementById('main-screen'),
    
    // Welcome Buttons
    btnNewTrip: document.getElementById('btn-new-trip'),
    btnWelcomeLists: document.getElementById('btn-welcome-lists'),
    btnImportTrip: document.getElementById('btn-import-trip'),
    btnWelcomeChangelog: document.getElementById('btn-welcome-changelog'),
    welcomeVersionLabel: document.getElementById('welcome-version-label'),
    
    // Header Info
    btnHeaderListsTrigger: document.getElementById('btn-header-lists-trigger'),
    tripTitleDisplay: document.getElementById('trip-title-display'),
    tripDatesDisplay: document.getElementById('trip-dates-display'),
    btnOpenLists: document.getElementById('btn-open-lists'),
    btnTripSettings: document.getElementById('btn-trip-settings'),
    btnExport: document.getElementById('btn-export'),
    btnOpenChangelog: document.getElementById('btn-open-changelog'),
    btnShareTrip: document.getElementById('btn-share-trip'),
    
    // Nav Items
    navItems: document.querySelectorAll('.bottom-nav .nav-item'),
    sections: document.querySelectorAll('.content-section'),
    
    // Modals
    modalTrip: document.getElementById('modal-trip'),
    modalParticipant: document.getElementById('modal-participant'),
    modalExpense: document.getElementById('modal-expense'),
    modalIncome: document.getElementById('modal-income'),
    modalImport: document.getElementById('modal-import'),
    modalShare: document.getElementById('modal-share'),
    modalIdentity: document.getElementById('modal-identity'),
    modalLists: document.getElementById('modal-lists'),
    modalChangelog: document.getElementById('modal-changelog'),

    // Multi-list & Changelog Elements
    listsContainer: document.getElementById('lists-container'),
    btnListsNew: document.getElementById('btn-lists-new'),
    btnListsImport: document.getElementById('btn-lists-import'),
    tripSettingsMeta: document.getElementById('trip-settings-meta'),
    settingsVersionLabel: document.getElementById('settings-version-label'),
    btnSettingsChangelog: document.getElementById('btn-settings-changelog'),
    changelogCurrentVersion: document.getElementById('changelog-current-version'),
    changelogList: document.getElementById('changelog-list'),
    
    // Forms
    formTrip: document.getElementById('form-trip'),
    formParticipant: document.getElementById('form-participant'),
    formExpense: document.getElementById('form-expense'),
    formIncome: document.getElementById('form-income'),
    formImport: document.getElementById('form-import'),
    formIdentity: document.getElementById('form-identity'),

    // Identity Modal
    identityExistingSection: document.getElementById('identity-existing-section'),
    identityParticipantsList: document.getElementById('identity-participants-list'),
    identityChoiceNew: document.getElementById('identity-choice-new'),
    identityNewNameInput: document.getElementById('identity-new-name'),
    btnCancelIdentity: document.getElementById('btn-cancel-identity'),
    btnCancelIdentityX: document.getElementById('btn-cancel-identity-x'),
    
    // Form Inputs
    tripIdInput: document.getElementById('trip-id'),
    tripNameInput: document.getElementById('trip-name'),
    tripCurrencySelect: document.getElementById('trip-currency'),
    tripBudgetInput: document.getElementById('trip-budget'),
    
    participantNameInput: document.getElementById('participant-name'),
    
    expenseIdInput: document.getElementById('expense-id'),
    expenseDescInput: document.getElementById('expense-description'),
    expenseCategorySelect: document.getElementById('expense-category'),
    expenseAmountInput: document.getElementById('expense-amount'),
    expenseCurrencySelect: document.getElementById('expense-currency'),
    expenseExchangeRateRow: document.getElementById('exchange-rate-row'),
    expenseExchangeRateInput: document.getElementById('expense-exchange-rate'),
    exchangeRatePreview: document.getElementById('exchange-rate-preview'),
    expenseAmountCurrencyLabel: document.getElementById('expense-amount-currency-label'),
    expenseDateInput: document.getElementById('expense-date'),
    expensePayerSelect: document.getElementById('expense-payer'),
    expenseSplitsList: document.getElementById('expense-splits-list'),
    btnSplitAll: document.getElementById('btn-split-all'),
    btnSplitNone: document.getElementById('btn-split-none'),

    // OCR Elements
    ocrDropZone: document.getElementById('ocr-drop-zone'),
    ocrFileInput: document.getElementById('ocr-file-input'),
    ocrLoadingOverlay: document.getElementById('ocr-loading'),
    ocrProgressText: document.getElementById('ocr-progress-text'),
    
    incomeIdInput: document.getElementById('income-id'),
    incomePayerSelect: document.getElementById('income-payer'),
    incomeAmountInput: document.getElementById('income-amount'),
    incomeAmountCurrencyLabel: document.getElementById('income-amount-currency-label'),
    incomeDateInput: document.getElementById('income-date'),
    
    importFileInput: document.getElementById('import-file-input'),
    dropZone: document.getElementById('drop-zone'),
    importFilename: document.getElementById('import-filename'),
    btnConfirmImport: document.getElementById('btn-confirm-import'),
    
    // Dashboard Stats
    statTotalSpent: document.getElementById('stat-total-spent'),
    statPotBalance: document.getElementById('stat-pot-balance'),
    statPotTotalContrib: document.getElementById('stat-pot-total-contrib'),
    statParticipantsCount: document.getElementById('stat-participants-count'),
    statParticipantsLabel: document.getElementById('stat-participants-label'),
    statAvgSpent: document.getElementById('stat-avg-spent'),
    miniTransactionsList: document.getElementById('mini-transactions-list'),
    btnViewAllTransactions: document.getElementById('btn-view-all-transactions'),
    
    // Transactions View
    btnMainAddExpense: document.getElementById('btn-add-expense'),
    btnMainAddIncome: document.getElementById('btn-add-income'),
    searchTxInput: document.getElementById('search-transaction'),
    filterTxType: document.getElementById('filter-type'),
    filterTxCategory: document.getElementById('filter-category'),
    mainTransactionsList: document.getElementById('main-transactions-list'),
    
    // Participants View
    btnMainAddParticipant: document.getElementById('btn-add-participant'),
    participantsList: document.getElementById('participants-list'),
    
    // Settlement View
    balancesList: document.getElementById('balances-list'),
    transfersList: document.getElementById('transfers-list'),

    // Activity View
    activityActorBanner: document.getElementById('activity-actor-banner'),
    activityLogList: document.getElementById('activity-log-list')
};

// --- VIEW NAVIGATION ---
function switchTab(targetSectionId) {
    // Update nav active classes
    elements.navItems.forEach(item => {
        if (item.getAttribute('data-target') === targetSectionId) {
            item.classList.add('active');
        } else {
            item.classList.remove('active');
        }
    });

    // Update section active classes
    elements.sections.forEach(section => {
        if (section.id === targetSectionId) {
            section.classList.add('active');
            section.style.display = 'flex';
        } else {
            section.classList.remove('active');
            section.style.display = 'none';
        }
    });

    // Render components corresponding to the active view
    refreshActiveView(targetSectionId);
}

function refreshActiveView(viewId) {
    if (viewId === 'view-dashboard') {
        renderDashboardView();
    } else if (viewId === 'view-transactions') {
        renderTransactionsView();
    } else if (viewId === 'view-participants') {
        renderParticipantsView();
    } else if (viewId === 'view-settlement') {
        renderSettlementView();
    } else if (viewId === 'view-activity') {
        renderActivityView();
    }
}

export function refreshAllViews() {
    if (elements.welcomeVersionLabel) {
        elements.welcomeVersionLabel.textContent = `v${APP_VERSION}`;
    }
    if (elements.settingsVersionLabel) {
        elements.settingsVersionLabel.textContent = `Versione app: v${APP_VERSION}`;
    }
    if (elements.changelogCurrentVersion) {
        elements.changelogCurrentVersion.textContent = `v${APP_VERSION}`;
    }

    if (!state.trip.id) {
        elements.welcomeScreen.classList.add('active');
        elements.mainScreen.classList.remove('active');
        if (elements.btnWelcomeLists) {
            const hasSavedLists = getAllTripsList().length > 0;
            elements.btnWelcomeLists.style.display = hasSavedLists ? 'inline-flex' : 'none';
        }
    } else {
        elements.welcomeScreen.classList.remove('active');
        elements.mainScreen.classList.add('active');
        
        // Header titles
        elements.tripTitleDisplay.textContent = state.trip.name;
        const budgetText = state.trip.budget ? ` | Budget: ${formatCurrency(state.trip.budget)}` : '';
        const participantsLabel = formatCountLabel(state.trip.participants.length, 'Partecipante', 'Partecipanti');
        elements.tripDatesDisplay.textContent = `${participantsLabel}${budgetText}`;

        // Refresh currently active tab
        const activeNav = document.querySelector('.bottom-nav .nav-item.active');
        if (activeNav) {
            refreshActiveView(activeNav.getAttribute('data-target'));
        } else {
            switchTab('view-dashboard');
        }
    }
}

// --- MODAL UTILS ---
function openModal(modal) {
    modal.classList.add('active');
}

function closeModal(modal) {
    modal.classList.remove('active');
}

function closeAllModals() {
    document.querySelectorAll('.modal-overlay').forEach(modal => {
        closeModal(modal);
    });
}

// --- VIEW RENDERING ENGINE ---

// 1. DASHBOARD VIEW
function renderDashboardView() {
    const totalSpent = getTotalSpent();
    const pot = getPotStats();
    const count = state.trip.participants.length;
    const avg = count > 0 ? totalSpent / count : 0;

    // Set numbers
    elements.statTotalSpent.textContent = formatCurrency(totalSpent);
    elements.statPotBalance.textContent = formatCurrency(pot.balance);
    elements.statPotTotalContrib.textContent = `Tot. Contributi: ${formatCurrency(pot.totalContributions)}`;
    elements.statParticipantsCount.textContent = count;
    if (elements.statParticipantsLabel) {
        elements.statParticipantsLabel.textContent = count === 1 ? 'Partecipante' : 'Partecipanti';
    }
    elements.statAvgSpent.textContent = `Quota Media: ${formatCurrency(avg)} / persona`;

    // Render visual categories chart
    const catSpending = getCategorySpending();
    renderCategoryChart('chart-categories', catSpending);

    // List recent transactions (first 5)
    elements.miniTransactionsList.innerHTML = '';
    const recent = state.trip.transactions.slice(0, 5);

    if (recent.length === 0) {
        elements.miniTransactionsList.innerHTML = `
            <div class="empty-state">
                <i class="fa-solid fa-receipt"></i>
                <p>Nessuna transazione registrata.</p>
            </div>
        `;
    } else {
        recent.forEach(tx => {
            elements.miniTransactionsList.appendChild(createTransactionDOMRow(tx, true));
        });
    }
}

// Helper to render transaction item
function createTransactionDOMRow(tx, isMini = false) {
    const row = document.createElement('div');
    row.className = 'transaction-item';
    
    // Category icon details
    const catIcons = {
        'Cibo': '🍔',
        'Alloggio': '🏨',
        'Trasporti': '🚗',
        'Svago': '🎭',
        'Altro': '📦'
    };
    
    const iconStr = tx.type === 'income' ? '💰' : (catIcons[tx.category] || '📦');
    const badgeClass = tx.type === 'income' ? 'badge-Income' : `badge-${tx.category}`;

    // Date formatting
    const formattedDate = new Date(tx.date).toLocaleDateString('it-IT', {
        day: 'numeric',
        month: 'short'
    });

    // Payer text
    let payerText = '';
    if (tx.type === 'income') {
        const payer = state.trip.participants.find(p => p.id === tx.payerId);
        payerText = `da ${payer ? payer.name : 'Sconosciuto'}`;
    } else {
        if (tx.payerId === 'cassa_comune') {
            payerText = 'da Cassa Comune';
        } else {
            const payer = state.trip.participants.find(p => p.id === tx.payerId);
            payerText = `da ${payer ? payer.name : 'Sconosciuto'}`;
        }
    }

    // Split list text
    let splitSubText = '';
    if (tx.type === 'expense') {
        const splitCount = tx.splitIds ? tx.splitIds.length : 0;
        if (splitCount === 1) {
            splitSubText = ' • 1 persona';
        } else if (splitCount === state.trip.participants.length) {
            splitSubText = ' • Diviso equamente';
        } else {
            splitSubText = ` • Diviso tra ${formatCountLabel(splitCount, 'persona', 'persone')}`;
        }
    }

    // Currency Formatting for Multi-Currency displays
    let amountText = formatCurrency(tx.amount);
    let origCurrencyDetails = '';
    if (tx.type === 'expense' && tx.originalCurrency && tx.originalCurrency !== state.trip.currency) {
        origCurrencyDetails = `<span class="sub-text d-block" style="font-size: 0.82rem; font-weight: normal; margin-top: 0.15rem;">(${tx.originalAmount.toFixed(2)} ${tx.originalCurrency})</span>`;
    }

    row.innerHTML = `
        <div class="transaction-left">
            <div class="category-badge ${badgeClass}">${iconStr}</div>
            <div class="transaction-info">
                <span class="transaction-desc">${tx.description || (tx.type === 'income' ? 'Versamento' : 'Spesa')}</span>
                <span class="transaction-meta">${formattedDate} • Pagato ${payerText}${splitSubText}</span>
            </div>
        </div>
        <div class="transaction-right">
            <div>
                <span class="transaction-amount ${tx.type === 'income' ? 'amount-income' : 'amount-expense'}">
                    ${tx.type === 'income' ? '+' : ''}${amountText}
                </span>
                ${origCurrencyDetails}
            </div>
            ${!isMini ? `
            <div class="transaction-actions" style="margin-left: 1rem;">
                <button class="btn-icon btn-sm btn-edit-tx" data-id="${tx.id}" title="Modifica"><i class="fa-solid fa-edit"></i></button>
                <button class="btn-icon btn-sm btn-delete-tx text-danger" data-id="${tx.id}" title="Elimina"><i class="fa-solid fa-trash-can"></i></button>
            </div>
            ` : ''}
        </div>
    `;

    if (!isMini) {
        // Edit button listener
        row.querySelector('.btn-edit-tx').addEventListener('click', () => {
            setupEditTransactionModal(tx.id);
        });

        // Delete button listener
        row.querySelector('.btn-delete-tx').addEventListener('click', async () => {
            if (confirm(`Sei sicuro di voler eliminare la transazione "${tx.description}"?`)) {
                const identity = await ensureActorIdentity();
                if (!identity) return;
                const logs = identity.createdLogEntry ? [identity.createdLogEntry] : [];
                const amountLabel = formatCurrency(tx.amount);
                const action = tx.type === 'income' ? 'income_delete' : 'expense_delete';
                const summary = tx.type === 'income'
                    ? `ha eliminato versamento ${amountLabel}`
                    : `ha eliminato ${tx.description} ${amountLabel}`;
                deleteTransaction(tx.id);
                const entry = recordActivity(action, summary, identity.actor, tx.id);
                if (entry) logs.push(entry);
                saveTripToStorage();
                syncCurrentTrip(logs);
                showToast("Transazione eliminata", "info");
                refreshAllViews();
            }
        });
    }

    return row;
}

// 2. TRANSACTIONS VIEW
function renderTransactionsView() {
    elements.mainTransactionsList.innerHTML = '';
    
    // Apply filters
    const searchVal = elements.searchTxInput.value.toLowerCase();
    const filterType = elements.filterTxType.value;
    const filterCategory = elements.filterTxCategory.value;

    const filtered = state.trip.transactions.filter(tx => {
        const matchesSearch = tx.description.toLowerCase().includes(searchVal);
        const matchesType = filterType === 'all' || tx.type === filterType;
        const matchesCategory = filterCategory === 'all' || (tx.type === 'expense' && tx.category === filterCategory);
        return matchesSearch && matchesType && matchesCategory;
    });

    if (filtered.length === 0) {
        elements.mainTransactionsList.innerHTML = `
            <div class="empty-state">
                <i class="fa-solid fa-search"></i>
                <p>Nessuna transazione corrispondente ai filtri impostati.</p>
            </div>
        `;
    } else {
        filtered.forEach(tx => {
            elements.mainTransactionsList.appendChild(createTransactionDOMRow(tx, false));
        });
    }
}

// 3. PARTICIPANTS VIEW
function renderParticipantsView() {
    elements.participantsList.innerHTML = '';
    const balances = getParticipantBalances();

    if (state.trip.participants.length === 0) {
        elements.participantsList.innerHTML = `
            <div class="empty-state col-span-all">
                <i class="fa-solid fa-users-slash"></i>
                <p>Nessun partecipante. Aggiungine uno per iniziare.</p>
            </div>
        `;
        return;
    }

    state.trip.participants.forEach(p => {
        const pBal = balances[p.id] || { paidOutOfPocket: 0, contributedToPot: 0, owedAmount: 0, netBalance: 0 };
        
        const card = document.createElement('div');
        let cardClass = 'participant-card glass';
        let balanceClass = 'balance-badge balance-neutral';
        let balanceSign = '';

        if (pBal.netBalance > 0.009) {
            cardClass += ' has-positive-balance';
            balanceClass = 'balance-badge balance-creditor';
            balanceSign = '+';
        } else if (pBal.netBalance < -0.009) {
            cardClass += ' has-negative-balance';
            balanceClass = 'balance-badge balance-debtor';
        }
        
        card.className = cardClass;
        
        // Initial of name for avatar
        const initial = p.name ? p.name.charAt(0).toUpperCase() : '?';

        card.innerHTML = `
            <div class="participant-header">
                <div class="participant-info">
                    <div class="avatar">${initial}</div>
                    <span class="participant-name">${p.name}</span>
                </div>
                <div class="header-right">
                    <button class="btn-icon btn-sm btn-rename-participant" data-id="${p.id}" title="Rinomina"><i class="fa-solid fa-pen"></i></button>
                    <button class="btn-icon btn-sm btn-delete-participant text-danger" data-id="${p.id}" title="Elimina"><i class="fa-solid fa-user-xmark"></i></button>
                </div>
            </div>
            
            <div class="participant-details">
                <div class="detail-item">
                    <span class="detail-label">Spese Personali</span>
                    <span class="detail-value text-info">${formatCurrency(pBal.paidOutOfPocket)}</span>
                </div>
                <div class="detail-item">
                    <span class="detail-label">Versato in Pot</span>
                    <span class="detail-value text-success">${formatCurrency(pBal.contributedToPot)}</span>
                </div>
                <div class="detail-item mt-3">
                    <span class="detail-label">Totale Pagato</span>
                    <span class="detail-value">${formatCurrency(pBal.paidOutOfPocket + pBal.contributedToPot)}</span>
                </div>
                <div class="detail-item mt-3">
                    <span class="detail-label">Quota Dovuta</span>
                    <span class="detail-value text-danger">${formatCurrency(pBal.owedAmount)}</span>
                </div>
            </div>
            
            <div class="participant-balance-row">
                <span class="sub-text">Stato Saldo:</span>
                <span class="${balanceClass}">${balanceSign}${formatCurrency(pBal.netBalance)}</span>
            </div>
        `;

        // Rename listener
        card.querySelector('.btn-rename-participant').addEventListener('click', async () => {
            const oldName = p.name;
            const newName = prompt(`Modifica il nome di "${oldName}":`, oldName);
            if (newName && newName.trim() !== '' && newName.trim() !== oldName) {
                const identity = await ensureActorIdentity();
                if (!identity) return;
                const logs = identity.createdLogEntry ? [identity.createdLogEntry] : [];
                p.name = newName.trim().slice(0, 80);
                const entry = recordActivity('participant_rename', `ha rinominato ${oldName} in ${p.name}`, identity.actor);
                if (entry) logs.push(entry);
                saveTripToStorage();
                syncCurrentTrip(logs);
                showToast("Partecipante rinominato", "success");
                refreshAllViews();
            }
        });

        // Delete listener
        card.querySelector('.btn-delete-participant').addEventListener('click', async () => {
            if (confirm(`Sei sicuro di voler eliminare ${p.name}? Le transazioni associate verranno ricalcolate o eliminate.`)) {
                const identity = await ensureActorIdentity();
                if (!identity) return;
                const logs = identity.createdLogEntry ? [identity.createdLogEntry] : [];
                const removedName = p.name;
                deleteParticipant(p.id);
                const entry = recordActivity('participant_delete', `ha rimosso ${removedName}`, identity.actor);
                if (entry) logs.push(entry);
                saveTripToStorage();
                syncCurrentTrip(logs);
                showToast(`Partecipante "${removedName}" rimosso`, "info");
                refreshAllViews();
            }
        });

        elements.participantsList.appendChild(card);
    });
}

// 4. SETTLEMENT VIEW
function renderSettlementView() {
    elements.balancesList.innerHTML = '';
    elements.transfersList.innerHTML = '';

    const balances = getParticipantBalances();
    const transfers = calculateTransfers();
    const pot = getPotStats();

    // 4.1 Render Individual Balances List
    if (state.trip.participants.length === 0) {
        elements.balancesList.innerHTML = `
            <div class="empty-state">
                <i class="fa-solid fa-users-slash"></i>
                <p>Nessun partecipante registrato.</p>
            </div>
        `;
    } else {
        state.trip.participants.forEach(p => {
            const b = balances[p.id] || { netBalance: 0 };
            const div = document.createElement('div');
            div.className = 'balance-item';
            
            let statusText = 'In pari';
            let statusClass = 'text-info';
            let amountText = formatCurrency(0);

            if (b.netBalance > 0.009) {
                statusText = 'Deve ricevere';
                statusClass = 'text-success';
                amountText = `+${formatCurrency(b.netBalance)}`;
            } else if (b.netBalance < -0.009) {
                statusText = 'Deve dare';
                statusClass = 'text-danger';
                amountText = formatCurrency(Math.abs(b.netBalance));
            }

            div.innerHTML = `
                <div class="balance-left">
                    <span class="font-bold d-block">${p.name}</span>
                    <span class="sub-text ${statusClass}">${statusText}</span>
                </div>
                <div class="balance-right font-bold text-lg">
                    <span class="${statusClass}">${amountText}</span>
                </div>
            `;
            elements.balancesList.appendChild(div);
        });

        // Add the Pot remaining balance if any
        if (Math.abs(pot.balance) > 0.009) {
            const div = document.createElement('div');
            div.className = 'balance-item';
            div.innerHTML = `
                <div class="balance-left">
                    <span class="font-bold d-block">Restante Cassa Comune</span>
                    <span class="sub-text text-success">Denaro contante inutilizzato</span>
                </div>
                <div class="balance-right font-bold text-lg text-success">
                    <span>${formatCurrency(pot.balance)}</span>
                </div>
            `;
            elements.balancesList.appendChild(div);
        }
    }

    // 4.2 Render Transfers
    if (transfers.length === 0) {
        elements.transfersList.innerHTML = `
            <div class="empty-state">
                <i class="fa-solid fa-circle-check text-success"></i>
                <p>Nessun debito da compensare. Siete tutti in pari!</p>
            </div>
        `;
    } else {
        transfers.forEach(t => {
            const div = document.createElement('div');
            div.className = 'transfer-item';

            let actionText = '';
            let payerName = t.from.name;
            let payeeName = t.to.name;

            if (t.from.id === 'cassa_comune') {
                actionText = `Preleva <strong>${formatCurrency(t.amount)}</strong> dalla <strong>Cassa Comune</strong> e restituiscili a <strong>${payeeName}</strong>.`;
            } else if (t.to.id === 'cassa_comune') {
                // Potentially a payment to the pot
                actionText = `<strong>${payerName}</strong> deve versare <strong>${formatCurrency(t.amount)}</strong> nella <strong>Cassa Comune</strong>.`;
            } else {
                actionText = `<strong>${payerName}</strong> deve pagare <strong>${formatCurrency(t.amount)}</strong> a <strong>${payeeName}</strong>.`;
            }

            div.innerHTML = `
                <div class="transfer-main">
                    <div class="transfer-path">
                        <span class="transfer-person">${payerName}</span>
                        <span class="transfer-arrow"><i class="fa-solid fa-arrow-right"></i></span>
                        <span class="transfer-person">${payeeName}</span>
                    </div>
                    <span class="transfer-amount">${formatCurrency(t.amount)}</span>
                </div>
                <p class="sub-text mt-1 text-primary-hover">${actionText}</p>
            `;
            elements.transfersList.appendChild(div);
        });
    }
}

// 5. ACTIVITY LOG VIEW (READ-ONLY / APPEND-ONLY)
function renderActivityView() {
    if (!elements.activityLogList) return;

    const actor = getStoredActor(state.trip.id);
    if (elements.activityActorBanner) {
        elements.activityActorBanner.textContent = actor
            ? `Su questo dispositivo risulti come: ${actor.name} (nome dichiarato, non modificabile)`
            : 'Ti verrà chiesto chi sei alla prima azione che registra un evento.';
    }

    elements.activityLogList.innerHTML = '';
    const entries = normalizeLogEntries(state.trip.log);

    if (entries.length === 0) {
        elements.activityLogList.innerHTML = `
            <div class="empty-state">
                <i class="fa-solid fa-clock-rotate-left"></i>
                <p>Nessuna attività registrata ancora.</p>
            </div>
        `;
        return;
    }

    const iconMap = {
        expense_add: { cls: 'activity-icon-add', icon: 'fa-plus' },
        expense_edit: { cls: 'activity-icon-edit', icon: 'fa-pen' },
        expense_delete: { cls: 'activity-icon-delete', icon: 'fa-trash-can' },
        income_add: { cls: 'activity-icon-add', icon: 'fa-piggy-bank' },
        income_edit: { cls: 'activity-icon-edit', icon: 'fa-pen' },
        income_delete: { cls: 'activity-icon-delete', icon: 'fa-trash-can' },
        participant_add: { cls: 'activity-icon-add', icon: 'fa-user-plus' },
        participant_rename: { cls: 'activity-icon-edit', icon: 'fa-user-pen' },
        participant_delete: { cls: 'activity-icon-delete', icon: 'fa-user-xmark' },
        trip_create: { cls: 'activity-icon-meta', icon: 'fa-plane-departure' },
        trip_edit: { cls: 'activity-icon-meta', icon: 'fa-sliders' },
        trip_share: { cls: 'activity-icon-meta', icon: 'fa-share-nodes' }
    };

    entries.forEach(entry => {
        const meta = iconMap[entry.action] || { cls: 'activity-icon-meta', icon: 'fa-circle-info' };

        const isExpenseAction = entry.action === 'expense_add' || entry.action === 'expense_edit';
        const isIncomeAction = entry.action === 'income_add' || entry.action === 'income_edit';
        const isDeleteTxAction = entry.action === 'expense_delete' || entry.action === 'income_delete';
        const isParticipantAction = entry.action === 'participant_add' || entry.action === 'participant_rename' || entry.action === 'participant_delete';
        const isTripEditAction = entry.action === 'trip_edit';

        const linkedTx = (isExpenseAction || isIncomeAction)
            ? resolveTransactionForLogEntry(entry, state.trip.transactions, state.trip.participants, formatCurrency)
            : null;

        let clickHandler = null;
        let ariaLabel = null;
        let isNavigable = false;

        if (linkedTx) {
            isNavigable = true;
            ariaLabel = linkedTx.type === 'income' ? 'Apri versamento collegato' : 'Apri spesa collegata';
            clickHandler = () => setupEditTransactionModal(linkedTx.id);
        } else if (isExpenseAction || entry.action === 'expense_delete') {
            clickHandler = () => showToast('Spesa non più presente', 'info');
        } else if (isIncomeAction || entry.action === 'income_delete') {
            clickHandler = () => showToast('Versamento non più presente', 'info');
        } else if (isParticipantAction) {
            isNavigable = true;
            ariaLabel = 'Vai alla sezione Persone';
            clickHandler = () => switchTab('view-participants');
        } else if (isTripEditAction) {
            isNavigable = true;
            ariaLabel = 'Apri impostazioni viaggio';
            clickHandler = () => openTripSettingsModal();
        }

        const row = document.createElement('div');
        row.className = isNavigable ? 'activity-item activity-item-clickable' : (isDeleteTxAction || isExpenseAction || isIncomeAction ? 'activity-item activity-item-missing' : 'activity-item');

        if (clickHandler) {
            row.addEventListener('click', clickHandler);
        }
        if (isNavigable) {
            row.setAttribute('role', 'button');
            row.setAttribute('tabindex', '0');
            if (ariaLabel) {
                row.setAttribute('aria-label', ariaLabel);
                row.title = ariaLabel;
            }
            row.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    clickHandler();
                }
            });
        }

        const iconWrap = document.createElement('div');
        iconWrap.className = `activity-icon ${meta.cls}`;
        const iconEl = document.createElement('i');
        iconEl.className = `fa-solid ${meta.icon}`;
        iconWrap.appendChild(iconEl);

        const body = document.createElement('div');
        body.className = 'activity-body';

        const textEl = document.createElement('div');
        textEl.className = 'activity-text';
        const actorStrong = document.createElement('strong');
        actorStrong.textContent = entry.actor;
        textEl.appendChild(actorStrong);
        textEl.appendChild(document.createTextNode(` ${entry.summary}`));

        const timeEl = document.createElement('div');
        timeEl.className = 'activity-time';
        timeEl.textContent = formatActivityTimestamp(entry.timestamp);

        body.appendChild(textEl);
        body.appendChild(timeEl);

        row.appendChild(iconWrap);
        row.appendChild(body);

        if (isNavigable) {
            const chevron = document.createElement('span');
            chevron.className = 'activity-chevron';
            chevron.setAttribute('aria-hidden', 'true');
            const chevIcon = document.createElement('i');
            chevIcon.className = 'fa-solid fa-chevron-right';
            chevron.appendChild(chevIcon);
            row.appendChild(chevron);
        }

        elements.activityLogList.appendChild(row);
    });
}

// --- POPULATE DROPDOWNS & CHECKBOX SPLITS ---
function populatePayerDropdowns() {
    // Clear
    elements.expensePayerSelect.innerHTML = '';
    elements.incomePayerSelect.innerHTML = '';

    if (state.trip.participants.length === 0) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = 'Aggiungi prima i partecipanti';
        elements.expensePayerSelect.appendChild(option.cloneNode(true));
        elements.incomePayerSelect.appendChild(option.cloneNode(true));
        return;
    }

    // Payer Select Expense: always a participant.
    // (Legacy expenses paid by "Cassa Comune" keep that value only when edited:
    // see setupEditTransactionModal, which re-adds the old option for those.)
    state.trip.participants.forEach(p => {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = `👤 ${p.name}`;
        
        elements.expensePayerSelect.appendChild(opt.cloneNode(true));
        elements.incomePayerSelect.appendChild(opt.cloneNode(true));
    });

    // Default payer: the declared identity on this device («Chi sei?»),
    // otherwise the first participant.
    const actor = getStoredActor(state.trip.id);
    const defaultPayerId = (actor && state.trip.participants.some(p => p.id === actor.participantId))
        ? actor.participantId
        : state.trip.participants[0].id;
    elements.expensePayerSelect.value = defaultPayerId;
    elements.incomePayerSelect.value = defaultPayerId;
}

function populateSplitsList(checkedIds = []) {
    elements.expenseSplitsList.innerHTML = '';
    
    if (state.trip.participants.length === 0) {
        elements.expenseSplitsList.innerHTML = '<span class="sub-text p-2">Nessun partecipante disponibile</span>';
        return;
    }

    state.trip.participants.forEach(p => {
        const div = document.createElement('div');
        div.className = 'split-item';
        
        const isChecked = checkedIds.length === 0 || checkedIds.includes(p.id);
        
        div.innerHTML = `
            <input type="checkbox" id="split-user-${p.id}" value="${p.id}" ${isChecked ? 'checked' : ''}>
            <label for="split-user-${p.id}">${p.name}</label>
        `;
        
        // Clicking the row toggles the checkbox
        div.addEventListener('click', (e) => {
            if (e.target.tagName !== 'INPUT') {
                const cb = div.querySelector('input');
                cb.checked = !cb.checked;
            }
        });
        
        elements.expenseSplitsList.appendChild(div);
    });
}

// --- CURRENCY & EXCHANGE RATES EVENT HANDLERS ---
async function fetchOnlineExchangeRate(fromCurrency, toCurrency) {
    try {
        const response = await fetch(`https://open.er-api.com/v6/latest/${toCurrency}`);
        if (!response.ok) throw new Error("Errore di rete");
        const data = await response.json();
        if (data && data.result === 'success' && data.rates && data.rates[fromCurrency]) {
            // 1 fromCurrency = (1 / rates[fromCurrency]) toCurrency
            return 1 / data.rates[fromCurrency];
        }
        throw new Error("Formato tassi non valido");
    } catch (e) {
        console.error("Error fetching exchange rate:", e);
        throw e;
    }
}

async function handleExpenseCurrencyChange() {
    const selectedCurrency = elements.expenseCurrencySelect.value;
    const baseCurrency = state.trip.currency;
    
    // Set currency label next to amount input
    elements.expenseAmountCurrencyLabel.textContent = selectedCurrency;

    if (selectedCurrency !== baseCurrency) {
        elements.expenseExchangeRateRow.style.display = 'flex';
        
        // Temporarily disable while fetching online rate
        elements.expenseExchangeRateInput.disabled = true;
        elements.expenseExchangeRateInput.placeholder = "Caricamento tasso online...";
        elements.exchangeRatePreview.textContent = "Recupero tasso di cambio online...";

        try {
            const onlineRate = await fetchOnlineExchangeRate(selectedCurrency, baseCurrency);
            elements.expenseExchangeRateInput.value = onlineRate.toFixed(4);
            showToast(`Tasso caricato online: 1 ${selectedCurrency} = ${onlineRate.toFixed(4)} ${baseCurrency}`, "success");
        } catch (error) {
            showToast("Impossibile caricare il tasso online. Inseriscilo manualmente.", "error");
            if (!elements.expenseExchangeRateInput.value) {
                elements.expenseExchangeRateInput.value = '1.0000';
            }
        } finally {
            elements.expenseExchangeRateInput.disabled = false;
            elements.expenseExchangeRateInput.placeholder = "Es. 0.9200";
            updateExchangeRatePreview();
        }
    } else {
        elements.expenseExchangeRateRow.style.display = 'none';
        elements.expenseExchangeRateInput.value = '';
        updateExchangeRatePreview();
    }
}

function updateExchangeRatePreview() {
    const selectedCurrency = elements.expenseCurrencySelect.value;
    const baseCurrency = state.trip.currency;
    const amount = parseFloat(elements.expenseAmountInput.value) || 0;
    
    if (selectedCurrency !== baseCurrency) {
        const rate = parseFloat(elements.expenseExchangeRateInput.value) || 0;
        const converted = amount * rate;
        elements.exchangeRatePreview.textContent = `Importo convertito: ${formatCurrency(converted)}`;
    } else {
        elements.exchangeRatePreview.textContent = `Importo convertito: ${formatCurrency(amount)}`;
    }
}


function openNewListModal() {
    elements.formTrip.reset();
    elements.tripIdInput.value = '';
    if (elements.tripSettingsMeta) {
        elements.tripSettingsMeta.style.display = 'none';
    }
    document.getElementById('modal-trip-title').textContent = 'Nuova lista';
    openModal(elements.modalTrip);
    setTimeout(() => elements.tripNameInput.focus(), 50);
}

function openTripSettingsModal() {
    if (!state.trip.id) return;
    elements.tripIdInput.value = state.trip.id;
    elements.tripNameInput.value = state.trip.name;
    elements.tripCurrencySelect.value = state.trip.currency;
    elements.tripBudgetInput.value = state.trip.budget || '';
    if (elements.tripSettingsMeta) {
        elements.tripSettingsMeta.style.display = 'flex';
    }
    if (elements.settingsVersionLabel) {
        elements.settingsVersionLabel.textContent = `Versione app: v${APP_VERSION}`;
    }
    document.getElementById('modal-trip-title').textContent = 'Impostazioni lista';
    openModal(elements.modalTrip);
}

// --- MULTI-LIST MANAGER («Le mie liste») ---
function renderListsModal() {
    if (!elements.listsContainer) return;
    elements.listsContainer.innerHTML = '';

    const lists = getAllTripsList();
    if (lists.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-layer-group';
        const text = document.createElement('p');
        text.textContent = 'Nessuna lista presente su questo dispositivo. Crea una nuova lista per iniziare.';
        empty.appendChild(icon);
        empty.appendChild(text);
        elements.listsContainer.appendChild(empty);
        return;
    }

    lists.forEach(item => {
        const card = document.createElement('div');
        card.className = `saved-list-card${item.isActive ? ' is-active' : ''}`;
        card.setAttribute('role', 'button');
        card.setAttribute('tabindex', '0');
        card.setAttribute('aria-label', `Apri lista ${item.name}`);

        const main = document.createElement('div');
        main.className = 'saved-list-main';

        const titleRow = document.createElement('div');
        titleRow.className = 'saved-list-title-row';

        const nameEl = document.createElement('span');
        nameEl.className = 'saved-list-name';
        nameEl.textContent = item.name;
        titleRow.appendChild(nameEl);

        if (item.isActive) {
            const activeBadge = document.createElement('span');
            activeBadge.className = 'header-active-badge';
            activeBadge.textContent = 'Attiva';
            titleRow.appendChild(activeBadge);
        }

        const isOnlineBadge = item.synced;
        const syncBadge = document.createElement('span');
        syncBadge.className = `sync-badge ${isOnlineBadge ? 'sync-online' : 'sync-offline'}`;
        const syncDot = document.createElement('span');
        syncDot.className = 'sync-dot';
        const syncText = document.createElement('span');
        syncText.textContent = isOnlineBadge ? 'Sincronizzata' : 'Non sincronizzata';
        syncBadge.appendChild(syncDot);
        syncBadge.appendChild(syncText);
        titleRow.appendChild(syncBadge);

        const meta = document.createElement('div');
        meta.className = 'saved-list-meta';

        const partSpan = document.createElement('span');
        partSpan.textContent = formatCountLabel(item.participantsCount, 'partecipante', 'partecipanti');
        meta.appendChild(partSpan);

        const spentSpan = document.createElement('span');
        spentSpan.appendChild(document.createTextNode('Spese: '));
        const spentStrong = document.createElement('strong');
        spentStrong.textContent = formatCurrencyForCode(item.totalSpent, item.currency);
        spentSpan.appendChild(spentStrong);
        meta.appendChild(spentSpan);

        const updatedLabel = formatListUpdatedAt(item.updatedAt);
        if (updatedLabel) {
            const dateSpan = document.createElement('span');
            dateSpan.textContent = `Aggiornata: ${updatedLabel}`;
            meta.appendChild(dateSpan);
        }

        main.appendChild(titleRow);
        main.appendChild(meta);

        const actions = document.createElement('div');
        actions.className = 'saved-list-actions';

        const renameBtn = document.createElement('button');
        renameBtn.type = 'button';
        renameBtn.className = 'btn-icon btn-sm';
        renameBtn.title = `Rinomina "${item.name}"`;
        renameBtn.setAttribute('aria-label', `Rinomina ${item.name}`);
        const renameIcon = document.createElement('i');
        renameIcon.className = 'fa-solid fa-pen';
        renameBtn.appendChild(renameIcon);
        renameBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            handleRenameTrip(item);
        });

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'btn-icon btn-sm text-danger';
        removeBtn.title = `Rimuovi "${item.name}" da questo dispositivo`;
        removeBtn.setAttribute('aria-label', `Rimuovi ${item.name} da questo dispositivo`);
        const removeIcon = document.createElement('i');
        removeIcon.className = 'fa-solid fa-trash-can';
        removeBtn.appendChild(removeIcon);
        removeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            handleRemoveTrip(item);
        });

        actions.appendChild(renameBtn);
        actions.appendChild(removeBtn);

        card.appendChild(main);
        card.appendChild(actions);

        const onActivate = () => activateTrip(item.id);
        card.addEventListener('click', onActivate);
        card.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onActivate();
            }
        });

        elements.listsContainer.appendChild(card);
    });
}

function openListsModal() {
    renderListsModal();
    openModal(elements.modalLists);
}

async function activateTrip(tripId) {
    if (!tripId) return;
    if (state.trip.id === tripId) {
        closeModal(elements.modalLists);
        return;
    }

    if (_identityResolver) resolveIdentityPrompt(null);
    stopListening();
    _syncActive = false;

    const switched = switchActiveTrip(tripId);
    if (!switched) {
        showToast('Lista non trovata su questo dispositivo.', 'error');
        renderListsModal();
        return;
    }

    closeModal(elements.modalLists);
    switchTab('view-dashboard');
    refreshAllViews();
    showToast(`Lista attiva: ${switched.name}`, 'info');

    if (isTripCloudLinked(tripId)) {
        startRealtimeSync(tripId);
        // Aggiorna silenziosamente i dati remoti più recenti preservando il log locale
        try {
            const remoteTrip = await loadTripFromFirebase(tripId);
            if (state.trip.id !== tripId) return;
            _pushInProgress = true;
            state.trip.name = remoteTrip.name;
            state.trip.currency = remoteTrip.currency;
            state.trip.budget = remoteTrip.budget ?? null;
            state.trip.participants = Array.isArray(remoteTrip.participants) ? remoteTrip.participants : [];
            state.trip.transactions = Array.isArray(remoteTrip.transactions) ? remoteTrip.transactions : [];
            state.trip.log = mergeLogEntries(state.trip.log, remoteTrip.log);
            const remoteTs = getRemoteUpdatedAt(tripId) || Date.now();
            saveTripToStorage({ synced: true, cloudLinked: true, updatedAt: remoteTs });
            _pushInProgress = false;
            refreshAllViews();
        } catch (e) {
            _pushInProgress = false;
            if (state.trip.id === tripId) {
                setTripSyncStatus(tripId, false);
                updateSyncIndicator(false);
            }
        }
    } else {
        updateSyncIndicator(false);
    }
}

async function handleRenameTrip(item) {
    const rawNewName = prompt(`Rinomina la lista "${item.name}":`, item.name);
    if (rawNewName === null) return;
    const newName = rawNewName.trim().slice(0, 120);
    if (!newName || newName === item.name) return;

    if (item.isActive) {
        const identity = await ensureActorIdentity();
        if (!identity) return;
        const logs = identity.createdLogEntry ? [identity.createdLogEntry] : [];
        updateTripSettings(newName, state.trip.currency, state.trip.budget);
        const entry = recordActivity('trip_edit', `ha rinominato la lista in "${state.trip.name}"`, identity.actor);
        if (entry) logs.push(entry);
        saveTripToStorage({ updatedAt: Date.now() });
        await syncCurrentTrip(logs);
        showToast('Lista rinominata', 'success');
        refreshAllViews();
        renderListsModal();
        return;
    }

    const updatedTrip = renameTripInRegistry(item.id, newName, Date.now());
    if (!updatedTrip) return;

    if (item.cloudLinked) {
        try {
            const savedAt = await saveTripToFirebase(updatedTrip);
            const storedActor = getStoredActor(item.id);
            if (storedActor) {
                const randSuffix = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
                    ? crypto.randomUUID()
                    : Date.now().toString(36);
                const logEntry = {
                    id: `log_${randSuffix}`.slice(0, 80),
                    action: 'trip_edit',
                    actor: storedActor.name,
                    summary: `ha rinominato la lista in "${updatedTrip.name}"`.slice(0, 240),
                    timestamp: Date.now()
                };
                updatedTrip.log = mergeLogEntries(updatedTrip.log, [logEntry]);
                upsertTripInRegistry(updatedTrip, { synced: true, cloudLinked: true, updatedAt: savedAt || Date.now() });
                await pushLogEntryToFirebase(item.id, logEntry);
            } else {
                setTripSyncStatus(item.id, true, { cloudLinked: true, updatedAt: savedAt || Date.now() });
            }
        } catch (e) {
            console.warn('Errore rinomina su Firebase:', e);
            setTripSyncStatus(item.id, false);
            showToast('Rinominata localmente. Sincronizzazione rimandata.', 'info');
        }
    }

    showToast('Lista rinominata', 'success');
    renderListsModal();
}

function handleRemoveTrip(item) {
    const confirmed = confirm(
        `Rimuovere "${item.name}" da questo dispositivo?\n\n` +
        'I dati online degli altri partecipanti NON verranno cancellati.'
    );
    if (!confirmed) return;

    if (item.isActive) {
        if (_identityResolver) resolveIdentityPrompt(null);
        stopListening();
        _syncActive = false;
    }

    const result = removeTripFromDevice(item.id);
    if (!result.removed) return;

    if (result.wasActive) {
        if (result.nextActiveTripId) {
            if (isTripCloudLinked(result.nextActiveTripId)) {
                startRealtimeSync(result.nextActiveTripId);
            } else {
                updateSyncIndicator(false);
            }
            showToast(`"${item.name}" rimossa da questo dispositivo.`, 'info');
            refreshAllViews();
            renderListsModal();
        } else {
            updateSyncIndicator(false);
            closeModal(elements.modalLists);
            refreshAllViews();
            showToast('Nessuna lista rimasta: creane una nuova per iniziare.', 'info');
            openNewListModal();
        }
    } else {
        showToast(`"${item.name}" rimossa da questo dispositivo.`, 'info');
        refreshAllViews();
        renderListsModal();
    }
}

// --- CHANGELOG («Novità» / «Registro aggiornamenti») ---
function renderChangelogModal() {
    if (elements.changelogCurrentVersion) {
        elements.changelogCurrentVersion.textContent = `v${APP_VERSION}`;
    }
    if (!elements.changelogList) return;
    elements.changelogList.innerHTML = '';

    CHANGELOG.forEach(entry => {
        const card = document.createElement('div');
        const isCurrent = entry.version === APP_VERSION;
        card.className = `changelog-entry${isCurrent ? ' is-current' : ''}`;

        const header = document.createElement('div');
        header.className = 'changelog-entry-header';

        const versionEl = document.createElement('span');
        versionEl.className = 'changelog-entry-version';
        versionEl.textContent = `v${entry.version}${isCurrent ? ' (attuale)' : ''}`;
        header.appendChild(versionEl);

        if (entry.date) {
            const dateEl = document.createElement('span');
            dateEl.className = 'changelog-entry-date';
            dateEl.textContent = entry.date;
            header.appendChild(dateEl);
        }

        const ul = document.createElement('ul');
        ul.className = 'changelog-entry-items';
        entry.changes.forEach(changeText => {
            const li = document.createElement('li');
            li.textContent = changeText;
            ul.appendChild(li);
        });

        card.appendChild(header);
        card.appendChild(ul);
        elements.changelogList.appendChild(card);
    });
}

function openChangelogModal() {
    renderChangelogModal();
    openModal(elements.modalChangelog);
}

// --- SETUP MODALS FOR EDIT ---
function setupEditTransactionModal(txId) {
    const tx = getTransaction(txId);
    if (!tx) return;

    if (tx.type === 'expense') {
        // Pre-fill Expense form
        elements.expenseIdInput.value = tx.id;
        elements.expenseDescInput.value = tx.description;
        elements.expenseCategorySelect.value = tx.category;
        elements.expenseDateInput.value = tx.date;
        
        populatePayerDropdowns();
        if (tx.payerId === 'cassa_comune') {
            // Legacy expense paid by the pot: keep the old value selectable so
            // editing other fields does not silently change who paid.
            const legacyOpt = document.createElement('option');
            legacyOpt.value = 'cassa_comune';
            legacyOpt.textContent = '🏦 Cassa Comune (vecchia spesa)';
            elements.expensePayerSelect.insertBefore(legacyOpt, elements.expensePayerSelect.firstChild);
        }
        elements.expensePayerSelect.value = tx.payerId;
        
        populateSplitsList(tx.splitIds);

        // Pre-fill currency values
        if (tx.originalCurrency && tx.originalCurrency !== state.trip.currency) {
            elements.expenseCurrencySelect.value = tx.originalCurrency;
            elements.expenseAmountInput.value = tx.originalAmount;
            elements.expenseExchangeRateInput.value = tx.exchangeRate;
        } else {
            elements.expenseCurrencySelect.value = state.trip.currency;
            elements.expenseAmountInput.value = tx.amount;
            elements.expenseExchangeRateInput.value = '';
        }
        
        handleExpenseCurrencyChange();
        
        document.getElementById('modal-expense-title').textContent = "Modifica Spesa";
        openModal(elements.modalExpense);
    } else {
        // Pre-fill Income form
        elements.incomeIdInput.value = tx.id;
        populatePayerDropdowns();
        elements.incomePayerSelect.value = tx.payerId;
        elements.incomeAmountInput.value = tx.amount;
        elements.incomeDateInput.value = tx.date;
        elements.incomeAmountCurrencyLabel.textContent = state.trip.currency;
        
        document.getElementById('modal-income-title').textContent = "Modifica Versamento in Cassa";
        openModal(elements.modalIncome);
    }
}

// --- RECEIPT OCR PARSING HEURISTICS ---
function parseReceiptText(text) {
    const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    
    // 1. Heuristics for Description:
    // Take the first line that looks like a store name (longer than 3 chars, avoids numbers and dates)
    let description = '';
    const dateRegex = /\d{2}[\/\-\.]\d{2}[\/\-\.]\d{2,4}/;
    for (let i = 0; i < Math.min(lines.length, 5); i++) {
        const line = lines[i];
        const lettersOnly = line.replace(/[^a-zA-Z\s]/g, '').trim();
        if (lettersOnly.length >= 3 && !dateRegex.test(line) && !line.toLowerCase().includes('piva') && !line.toLowerCase().includes('codice')) {
            description = line;
            break;
        }
    }
    if (!description && lines.length > 0) {
        description = lines[0].substring(0, 30);
    }
    
    // 2. Heuristics for Date:
    let date = new Date().toISOString().substring(0, 10); // fallback today
    for (const line of lines) {
        const match = line.match(/(\d{2})[\/\-\.](\d{2})[\/\-\.](\d{2,4})/);
        if (match) {
            let day = match[1];
            let month = match[2];
            let year = match[3];
            if (year.length === 2) {
                year = '20' + year;
            }
            date = `${year}-${month}-${day}`;
            break;
        }
    }

    // 3. Heuristics for Amount:
    // Extract decimal numbers (12,34 or 12.34)
    let amounts = [];
    lines.forEach(line => {
        const matches = line.match(/\d+[\.,]\d{2}\b/g);
        if (matches) {
            matches.forEach(m => {
                const cleanNum = parseFloat(m.replace(',', '.'));
                if (!isNaN(cleanNum)) {
                    amounts.push({ val: cleanNum, line: line.toLowerCase() });
                }
            });
        }
    });

    let detectedAmount = 0;
    // Look for lines containing totals keywords
    const totalLines = amounts.filter(a => 
        a.line.includes('totale') || 
        a.line.includes('total') || 
        a.line.includes('importo') || 
        a.line.includes('pagare') || 
        a.line.includes('somma') ||
        a.line.includes('eur') ||
        a.line.includes('chf')
    );

    if (totalLines.length > 0) {
        detectedAmount = Math.max(...totalLines.map(a => a.val));
    } else if (amounts.length > 0) {
        // Fallback: take the absolute maximum decimal value found
        detectedAmount = Math.max(...amounts.map(a => a.val));
    }

    // 4. Heuristics for Category:
    const fullTextLower = text.toLowerCase();
    let category = 'Altro';

    const catKeywords = {
        'Cibo': ['conad', 'coop', 'esselunga', 'carrefour', 'lidl', 'pam', 'penny', 'supermercato', 'ristorante', 'pizzeria', 'trattoria', 'osteria', 'bar', 'caffè', 'pub', 'cibo', 'pranzo', 'cena', 'colazione', 'spesa', 'alimentari', 'mcdonald', 'burger', 'pizza', 'pasta', 'panino', 'food', 'market'],
        'Alloggio': ['hotel', 'albergo', 'hostel', 'ostello', 'bnb', 'booking', 'airbnb', 'camera', 'soggiorno', 'alloggio', 'camping', 'campeggio', 'accomodation', 'stanza'],
        'Trasporti': ['benzina', 'carburante', 'diesel', 'gasolio', 'shell', 'eni', 'q8', 'ip', 'tamoil', 'autostrada', 'pedaggio', 'taxi', 'treno', 'trenitalia', 'italo', 'bus', 'autobus', 'metro', 'volo', 'aereo', 'ryanair', 'easyjet', 'parcheggio', 'parking', 'noleggio', 'rent', 'car', 'fuel', 'station'],
        'Svago': ['museo', 'cinema', 'teatro', 'concerto', 'biglietto', 'ticket', 'evento', 'mostra', 'tour', 'guida', 'parco', 'gardaland', 'funivia', 'skipass', 'museum', 'show', 'exhibition', 'attraction']
    };

    outerLoop:
    for (const [cat, keywords] of Object.entries(catKeywords)) {
        for (const word of keywords) {
            if (fullTextLower.includes(word)) {
                category = cat;
                break outerLoop;
            }
        }
    }

    // 5. Guess Currency
    let currency = state.trip.currency;
    if (fullTextLower.includes('chf') || fullTextLower.includes('franco') || fullTextLower.includes('svizzera')) {
        currency = 'CHF';
    } else if (fullTextLower.includes('$') || fullTextLower.includes('usd') || fullTextLower.includes('dollar')) {
        currency = 'USD';
    } else if (fullTextLower.includes('£') || fullTextLower.includes('gbp') || fullTextLower.includes('pound')) {
        currency = 'GBP';
    } else if (fullTextLower.includes('€') || fullTextLower.includes('eur') || fullTextLower.includes('euro')) {
        currency = 'EUR';
    }

    return {
        description: description.substring(0, 40),
        amount: detectedAmount || '',
        category,
        date,
        currency
    };
}

// --- EVENT BINDING & HANDLERS ---
export function bindUIEvents() {
    
    // --- 1. WELCOME ACTIONS ---
    elements.btnNewTrip.addEventListener('click', openNewListModal);

    if (elements.btnWelcomeLists) {
        elements.btnWelcomeLists.addEventListener('click', openListsModal);
    }

    if (elements.btnWelcomeChangelog) {
        elements.btnWelcomeChangelog.addEventListener('click', openChangelogModal);
    }

    elements.btnImportTrip.addEventListener('click', () => {
        elements.formImport.reset();
        elements.importFilename.textContent = '';
        elements.btnConfirmImport.disabled = true;
        openModal(elements.modalImport);
    });

    // --- 2. HEADER ACTIONS ---
    if (elements.btnHeaderListsTrigger) {
        elements.btnHeaderListsTrigger.addEventListener('click', openListsModal);
        elements.btnHeaderListsTrigger.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openListsModal();
            }
        });
    }

    if (elements.btnOpenLists) {
        elements.btnOpenLists.addEventListener('click', openListsModal);
    }

    if (elements.btnListsNew) {
        elements.btnListsNew.addEventListener('click', () => {
            closeModal(elements.modalLists);
            openNewListModal();
        });
    }

    if (elements.btnListsImport) {
        elements.btnListsImport.addEventListener('click', () => {
            closeModal(elements.modalLists);
            elements.formImport.reset();
            elements.importFilename.textContent = '';
            elements.btnConfirmImport.disabled = true;
            openModal(elements.modalImport);
        });
    }

    elements.btnTripSettings.addEventListener('click', openTripSettingsModal);

    if (elements.btnSettingsChangelog) {
        elements.btnSettingsChangelog.addEventListener('click', () => {
            closeModal(elements.modalTrip);
            openChangelogModal();
        });
    }

    if (elements.btnOpenChangelog) {
        elements.btnOpenChangelog.addEventListener('click', openChangelogModal);
    }

    elements.btnExport.addEventListener('click', () => {
        exportTripAsJSON();
        showToast("Esportazione JSON completata", "success");
    });

    // btn-share-trip is handled in section 11 (Cloud Share Logic)

    // --- 3. BOTTOM NAV ACTIONS ---
    elements.navItems.forEach(item => {
        item.addEventListener('click', () => {
            switchTab(item.getAttribute('data-target'));
        });
    });

    elements.btnViewAllTransactions.addEventListener('click', () => {
        switchTab('view-transactions');
    });

    // --- 4. ACTION BUTTONS ---
    elements.btnMainAddExpense.addEventListener('click', () => {
        if (state.trip.participants.length === 0) {
            showToast("Aggiungi almeno un partecipante prima di inserire una spesa", "error");
            switchTab('view-participants');
            return;
        }
        elements.formExpense.reset();
        elements.expenseIdInput.value = '';
        elements.expenseDateInput.value = new Date().toISOString().substring(0, 10);
        elements.expenseCurrencySelect.value = state.trip.currency;
        handleExpenseCurrencyChange();
        populatePayerDropdowns();
        populateSplitsList([]);
        document.getElementById('modal-expense-title').textContent = "Aggiungi Spesa";
        openModal(elements.modalExpense);
    });

    if (elements.btnMainAddIncome) elements.btnMainAddIncome.addEventListener('click', () => {
        if (state.trip.participants.length === 0) {
            showToast("Aggiungi almeno un partecipante prima di fare un versamento", "error");
            switchTab('view-participants');
            return;
        }
        elements.formIncome.reset();
        elements.incomeIdInput.value = '';
        elements.incomeDateInput.value = new Date().toISOString().substring(0, 10);
        elements.incomeAmountCurrencyLabel.textContent = state.trip.currency;
        populatePayerDropdowns();
        document.getElementById('modal-income-title').textContent = "Aggiungi Versamento in Cassa";
        openModal(elements.modalIncome);
    });

    elements.btnMainAddParticipant.addEventListener('click', () => {
        elements.formParticipant.reset();
        openModal(elements.modalParticipant);
    });

    // --- 5. MULTI-CURRENCY LISTENERS ---
    elements.expenseCurrencySelect.addEventListener('change', () => {
        handleExpenseCurrencyChange();
    });
    
    elements.expenseAmountInput.addEventListener('input', () => {
        updateExchangeRatePreview();
    });
    
    elements.expenseExchangeRateInput.addEventListener('input', () => {
        updateExchangeRatePreview();
    });

    // --- 6. OCR RECEIPTS SCANNING LOGIC ---
    const handleOCRFile = (file) => {
        if (!file) return;
        
        // Show Loading Overlay
        elements.ocrLoadingOverlay.style.display = 'flex';
        elements.ocrProgressText.textContent = "Caricamento OCR...";

        // Execute OCR using Tesseract.js
        Tesseract.recognize(
            file,
            'ita',
            { logger: m => {
                if (m.status === 'recognizing text') {
                    elements.ocrProgressText.textContent = `Scansione testo: ${Math.round(m.progress * 100)}%`;
                } else {
                    elements.ocrProgressText.textContent = m.status;
                }
            }}
        ).then(({ data: { text } }) => {
            const parsed = parseReceiptText(text);
            
            // Fill Fields
            if (parsed.description) elements.expenseDescInput.value = parsed.description;
            if (parsed.amount) elements.expenseAmountInput.value = parsed.amount;
            if (parsed.category) elements.expenseCategorySelect.value = parsed.category;
            if (parsed.date) elements.expenseDateInput.value = parsed.date;
            
            // Update currency selection
            elements.expenseCurrencySelect.value = parsed.currency;
            handleExpenseCurrencyChange();

            showToast("Scontrino scansionato!", "success");
        }).catch(err => {
            console.error("OCR Error: ", err);
            showToast("Errore durante la scansione. Riprova.", "error");
        }).finally(() => {
            elements.ocrLoadingOverlay.style.display = 'none';
        });
    };

    // Dropzone logic
    elements.ocrDropZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        elements.ocrDropZone.classList.add('dragover');
    });
    elements.ocrDropZone.addEventListener('dragleave', () => {
        elements.ocrDropZone.classList.remove('dragover');
    });
    elements.ocrDropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        elements.ocrDropZone.classList.remove('dragover');
        const file = e.dataTransfer.files[0];
        handleOCRFile(file);
    });
    elements.ocrDropZone.addEventListener('click', () => {
        elements.ocrFileInput.click();
    });
    elements.ocrFileInput.addEventListener('change', (e) => {
        const file = e.target.files[0];
        handleOCRFile(file);
    });

    // --- 7. MODAL FORM SUBMISSIONS ---

    // Identity Form («Chi sei?» definitivo)
    elements.identityNewNameInput.addEventListener('focus', () => {
        elements.identityChoiceNew.checked = true;
    });

    elements.formIdentity.addEventListener('submit', (e) => {
        e.preventDefault();
        const selected = elements.formIdentity.querySelector('input[name="identity-choice"]:checked');
        if (!selected) {
            showToast('Seleziona un partecipante o inserisci un nuovo nome.', 'error');
            return;
        }

        if (selected.value === '__new__') {
            const rawName = elements.identityNewNameInput.value.trim().slice(0, 80);
            if (!rawName) {
                showToast('Inserisci il tuo nome per continuare.', 'error');
                elements.identityNewNameInput.focus();
                return;
            }
            if (state.trip.participants.some(p => p.name.toLowerCase() === rawName.toLowerCase())) {
                showToast('Questo partecipante esiste già: selezionalo dall\'elenco sopra.', 'error');
                return;
            }
            const newParticipant = addParticipant(rawName);
            const actor = lockActorIdentity({ participantId: newParticipant.id, name: newParticipant.name });
            const createdLogEntry = recordActivity('participant_add', `ha aggiunto ${newParticipant.name}`, actor);
            saveTripToStorage();
            resolveIdentityPrompt({ actor, createdParticipant: true, createdLogEntry });
        } else {
            const participant = state.trip.participants.find(p => p.id === selected.value);
            if (!participant) {
                showToast('Partecipante non valido.', 'error');
                return;
            }
            const actor = lockActorIdentity({ participantId: participant.id, name: participant.name });
            resolveIdentityPrompt({ actor, createdParticipant: false, createdLogEntry: null });
        }
    });

    elements.btnCancelIdentity.addEventListener('click', () => resolveIdentityPrompt(null));
    elements.btnCancelIdentityX.addEventListener('click', () => resolveIdentityPrompt(null));
    
    // Trip Form (New / Settings)
    elements.formTrip.addEventListener('submit', async (e) => {
        e.preventDefault();
        const id = elements.tripIdInput.value;
        const name = elements.tripNameInput.value;
        const currency = elements.tripCurrencySelect.value;
        const budget = elements.tripBudgetInput.value;

        if (id) {
            // Edit
            const identity = await ensureActorIdentity();
            if (!identity) return;
            const logs = identity.createdLogEntry ? [identity.createdLogEntry] : [];
            updateTripSettings(name, currency, budget);
            const entry = recordActivity('trip_edit', `ha modificato le impostazioni della lista "${state.trip.name}"`, identity.actor);
            if (entry) logs.push(entry);
            saveTripToStorage({ updatedAt: Date.now() });
            syncCurrentTrip(logs);
            closeAllModals();
            showToast("Impostazioni salvate", "success");
            refreshAllViews();
        } else {
            // Create new list (preserves previous lists in registry)
            if (_identityResolver) resolveIdentityPrompt(null);
            stopListening();
            _syncActive = false;

            const created = initTrip(name, currency, budget);
            const newTripId = created.id;
            saveTripToStorage({ synced: false, cloudLinked: false, updatedAt: Date.now() });
            closeAllModals();
            switchTab('view-dashboard');
            refreshAllViews();

            // Sincronizza subito la nuova lista su Firebase
            try {
                const savedAt = await saveTripToFirebase(state.trip);
                if (state.trip.id === newTripId) {
                    setTripSyncStatus(newTripId, true, { cloudLinked: true, updatedAt: savedAt || Date.now() });
                    startRealtimeSync(newTripId);
                    showToast("Nuova lista creata e sincronizzata!", "success");
                }
            } catch (err) {
                console.warn('Sincronizzazione iniziale nuova lista fallita:', err);
                if (state.trip.id === newTripId) {
                    updateSyncIndicator(false);
                    showToast("Lista creata localmente. Sincronizzazione rimandata: controlla la connessione.", "info");
                }
            }

            // Chiedi «Chi sei?» subito dopo la creazione per registrare l'evento
            if (state.trip.id === newTripId) {
                const identity = await ensureActorIdentity();
                if (identity && state.trip.id === newTripId) {
                    const logs = identity.createdLogEntry ? [identity.createdLogEntry] : [];
                    const entry = recordActivity('trip_create', `ha creato la lista "${state.trip.name}"`, identity.actor);
                    if (entry) logs.push(entry);
                    saveTripToStorage({ updatedAt: Date.now() });
                    syncCurrentTrip(logs);
                    refreshAllViews();
                }
            }
        }
    });

    // Participant Form
    elements.formParticipant.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = elements.participantNameInput.value.trim().slice(0, 80);
        if (!name) return;
        
        if (state.trip.participants.some(p => p.name.toLowerCase() === name.toLowerCase())) {
            showToast("Un partecipante con questo nome esiste già!", "error");
            return;
        }

        const identity = await ensureActorIdentity();
        if (!identity) return;
        const logs = identity.createdLogEntry ? [identity.createdLogEntry] : [];

        // Se l'utente ha appena creato se stesso con lo stesso nome nel modale «Chi sei?», evita duplicati
        if (state.trip.participants.some(p => p.name.toLowerCase() === name.toLowerCase())) {
            saveTripToStorage();
            syncCurrentTrip(logs);
            closeAllModals();
            showToast(`"${name}" è già stato aggiunto`, "info");
            refreshAllViews();
            return;
        }

        addParticipant(name);
        const entry = recordActivity('participant_add', `ha aggiunto ${name}`, identity.actor);
        if (entry) logs.push(entry);
        saveTripToStorage();
        syncCurrentTrip(logs);
        closeAllModals();
        showToast(`Aggiunto ${name}`, "success");
        refreshAllViews();
    });

    // Expense Form
    elements.formExpense.addEventListener('submit', async (e) => {
        e.preventDefault();
        const id = elements.expenseIdInput.value;
        const desc = elements.expenseDescInput.value;
        const cat = elements.expenseCategorySelect.value;
        const amountVal = parseFloat(elements.expenseAmountInput.value);
        const currencyVal = elements.expenseCurrencySelect.value;
        const date = elements.expenseDateInput.value;
        const payer = elements.expensePayerSelect.value;
        
        // Find checked splits
        const checkedSplits = [];
        elements.expenseSplitsList.querySelectorAll('input[type="checkbox"]').forEach(cb => {
            if (cb.checked) checkedSplits.push(cb.value);
        });

        if (checkedSplits.length === 0) {
            showToast("Devi selezionare almeno un partecipante tra cui dividere la spesa!", "error");
            return;
        }

        const identity = await ensureActorIdentity();
        if (!identity) return;
        const logs = identity.createdLogEntry ? [identity.createdLogEntry] : [];

        // Multi-currency calculation
        let finalAmountInBase = amountVal;
        let origAmount = null;
        let origCurrency = null;
        let exRate = null;

        if (currencyVal !== state.trip.currency) {
            exRate = parseFloat(elements.expenseExchangeRateInput.value) || 1.0;
            finalAmountInBase = amountVal * exRate;
            origAmount = amountVal;
            origCurrency = currencyVal;
        }

        // Validate that if paid by cassa comune, there is enough cash
        if (payer === 'cassa_comune') {
            const pot = getPotStats();
            // Deduct the old amount if editing
            let previousTxAmount = 0;
            if (id) {
                const oldTx = getTransaction(id);
                if (oldTx && oldTx.payerId === 'cassa_comune') {
                    previousTxAmount = oldTx.amount;
                }
            }
            const currentPotBalance = pot.balance + previousTxAmount;
            if (currentPotBalance < finalAmountInBase) {
                showToast(`Nota: Cassa Comune in passivo di ${(finalAmountInBase - currentPotBalance).toFixed(2)} ${state.trip.currency}`, "info");
            }
        }

        const data = {
            description: desc,
            amount: finalAmountInBase,
            date: date,
            payerId: payer,
            category: cat,
            splitIds: checkedSplits,
            originalAmount: origAmount,
            originalCurrency: origCurrency,
            exchangeRate: exRate
        };

        const amountLabel = formatCurrency(finalAmountInBase);
        if (id) {
            // Edit
            updateTransaction(id, data);
            const entry = recordActivity('expense_edit', `ha modificato ${desc.trim()} ${amountLabel}`, identity.actor, id);
            if (entry) logs.push(entry);
            showToast("Spesa modificata", "success");
        } else {
            // Add
            const createdTx = addTransaction({ type: 'expense', ...data });
            const entry = recordActivity('expense_add', `ha aggiunto ${desc.trim()} ${amountLabel}`, identity.actor, createdTx.id);
            if (entry) logs.push(entry);
            showToast("Spesa registrata", "success");
        }

        saveTripToStorage();
        syncCurrentTrip(logs);
        closeAllModals();
        refreshAllViews();
    });

    // Splits helpers
    elements.btnSplitAll.addEventListener('click', () => {
        elements.expenseSplitsList.querySelectorAll('input[type="checkbox"]').forEach(cb => cb.checked = true);
    });

    elements.btnSplitNone.addEventListener('click', () => {
        elements.expenseSplitsList.querySelectorAll('input[type="checkbox"]').forEach(cb => cb.checked = false);
    });

    // Income Form (Contributions)
    elements.formIncome.addEventListener('submit', async (e) => {
        e.preventDefault();
        const id = elements.incomeIdInput.value;
        const payer = elements.incomePayerSelect.value;
        const amount = elements.incomeAmountInput.value;
        const date = elements.incomeDateInput.value;

        const identity = await ensureActorIdentity();
        if (!identity) return;
        const logs = identity.createdLogEntry ? [identity.createdLogEntry] : [];

        const data = {
            description: `Versamento Cassa Comune`,
            amount: amount,
            date: date,
            payerId: payer
        };

        const amountLabel = formatCurrency(parseFloat(amount) || 0);
        const payerName = getParticipantNameById(payer);

        if (id) {
            updateTransaction(id, data);
            const entry = recordActivity('income_edit', `ha modificato versamento ${amountLabel} (${payerName})`, identity.actor, id);
            if (entry) logs.push(entry);
            showToast("Versamento modificato", "success");
        } else {
            const createdTx = addTransaction({ type: 'income', ...data });
            const entry = recordActivity('income_add', `ha registrato versamento ${amountLabel} (${payerName})`, identity.actor, createdTx.id);
            if (entry) logs.push(entry);
            showToast("Versamento registrato", "success");
        }

        saveTripToStorage();
        syncCurrentTrip(logs);
        closeAllModals();
        refreshAllViews();
    });

    // --- 8. FILTERS AND SEARCH LISTENER ---
    elements.searchTxInput.addEventListener('input', () => renderTransactionsView());
    elements.filterTxType.addEventListener('change', () => renderTransactionsView());
    elements.filterTxCategory.addEventListener('change', () => renderTransactionsView());

    // --- 9. IMPORT FORM HANDLING ---
    let importedJSONContent = '';

    // Drag & Drop for Import Viaggio
    const handleDragOver = (e) => {
        e.preventDefault();
        elements.dropZone.classList.add('dragover');
    };

    const handleDragLeave = () => {
        elements.dropZone.classList.remove('dragover');
    };

    const processFile = (file) => {
        if (!file) return;
        
        elements.importFilename.textContent = `Caricato: ${file.name}`;
        
        const reader = new FileReader();
        reader.onload = (e) => {
            importedJSONContent = e.target.result;
            elements.btnConfirmImport.disabled = false;
        };
        reader.readAsText(file);
    };

    elements.dropZone.addEventListener('dragover', handleDragOver);
    elements.dropZone.addEventListener('dragenter', handleDragOver);
    elements.dropZone.addEventListener('dragleave', handleDragLeave);
    elements.dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        elements.dropZone.classList.remove('dragover');
        const file = e.dataTransfer.files[0];
        processFile(file);
    });

    elements.dropZone.addEventListener('click', () => {
        elements.importFileInput.click();
    });

    elements.importFileInput.addEventListener('change', (e) => {
        const file = e.target.files[0];
        processFile(file);
    });

    elements.formImport.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!importedJSONContent) return;

        try {
            const prevId = state.trip.id;
            const success = importTripFromJSON(importedJSONContent);
            if (success) {
                if (prevId && prevId !== state.trip.id) {
                    if (_identityResolver) resolveIdentityPrompt(null);
                    stopListening();
                    _syncActive = false;
                }
                if (isTripCloudLinked(state.trip.id)) {
                    startRealtimeSync(state.trip.id);
                } else {
                    updateSyncIndicator(false);
                }
                showToast("Lista importata con successo!", "success");
                closeAllModals();
                switchTab('view-dashboard');
                refreshAllViews();
            }
        } catch (error) {
            showToast("Errore di formato! File non valido.", "error");
        }
    });

    // --- 10. GLOBAL MODAL CANCEL/CLOSE ---
    document.querySelectorAll('.btn-close-modal').forEach(btn => {
        if (btn === elements.btnCancelIdentityX) return;
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            closeAllModals();
        });
    });

    document.querySelectorAll('.modal-overlay').forEach(modal => {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) {
                if (modal === elements.modalIdentity) {
                    resolveIdentityPrompt(null);
                } else {
                    closeModal(modal);
                }
            }
        });
    });

    // --- 11. CLOUD SHARE LOGIC (Firebase) ---
    const shareStatus = document.getElementById('share-status');
    const shareContent = document.getElementById('share-content');
    const shareLinkInput = document.getElementById('share-link-input');
    const shareQrImg = document.getElementById('share-qr-img');
    const btnCopyLink = document.getElementById('btn-copy-link');
    const btnShareWhatsapp = document.getElementById('btn-share-whatsapp');
    const btnShareNative = document.getElementById('btn-share-native');
    const btnSyncUpdate = document.getElementById('btn-sync-update');

    async function openShareModal() {
        if (!state.trip.id) {
            showToast('Nessun viaggio attivo da condividere', 'error');
            return;
        }
        openModal(elements.modalShare);
        shareStatus.style.display = 'block';
        shareContent.style.display = 'none';
        shareStatus.innerHTML = '<span class="spinner"></span> Caricamento su Firebase...';

        try {
            const wasSynced = _syncActive;
            const savedAt = await saveTripToFirebase(state.trip);
            if (!wasSynced) {
                const existingActor = getStoredActor(state.trip.id);
                if (existingActor) {
                    recordActivity('trip_share', 'ha condiviso la lista', existingActor);
                    saveTripToStorage({ synced: true, cloudLinked: true, updatedAt: savedAt || Date.now() });
                }
            }
            await pushMissingLogEntries(state.trip.id, state.trip.log);
            setTripSyncStatus(state.trip.id, true, { cloudLinked: true, updatedAt: savedAt || Date.now() });
            startRealtimeSync(state.trip.id);
            refreshAllViews();
            const link = getInviteLink(state.trip.id);

            shareLinkInput.value = link;
            shareQrImg.src = generateQRCodeUrl(link);

            btnCopyLink.onclick = () => {
                navigator.clipboard.writeText(link)
                    .then(() => showToast('Link copiato!', 'success'))
                    .catch(() => { shareLinkInput.select(); document.execCommand('copy'); showToast('Link copiato!', 'success'); });
            };
            btnShareWhatsapp.onclick = () => {
                const text = encodeURIComponent(`Unisciti al viaggio "${state.trip.name}" su Cassa Comune! ${link}`);
                window.open(`https://wa.me/?text=${text}`, '_blank');
            };
            btnShareNative.onclick = () => {
                if (navigator.share) {
                    navigator.share({ title: `Cassa Comune: ${state.trip.name}`, text: 'Unisciti al nostro viaggio!', url: link }).catch(() => {});
                } else {
                    navigator.clipboard.writeText(link)
                        .then(() => showToast('Link copiato!', 'success'))
                        .catch(() => { shareLinkInput.select(); document.execCommand('copy'); showToast('Link copiato!', 'success'); });
                }
            };
            btnSyncUpdate.onclick = async () => {
                btnSyncUpdate.disabled = true;
                btnSyncUpdate.innerHTML = '<span class="spinner"></span> Sincronizzazione...';
                try {
                    await saveTripToFirebase(state.trip);
                    await pushMissingLogEntries(state.trip.id, state.trip.log);
                    updateSyncIndicator(true);
                    showToast('Dati sincronizzati nel cloud!', 'success');
                } catch(e) {
                    updateSyncIndicator(false);
                    showToast('Errore sync: ' + e.message, 'error');
                } finally {
                    btnSyncUpdate.disabled = false;
                    btnSyncUpdate.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i> Sincronizza ora';
                }
            };

            shareStatus.style.display = 'none';
            shareContent.style.display = 'block';
        } catch(err) {
            updateSyncIndicator(false);
            shareStatus.innerHTML = '';
            const errIcon = document.createElement('i');
            errIcon.className = 'fa-solid fa-triangle-exclamation text-danger';
            shareStatus.appendChild(errIcon);
            shareStatus.appendChild(document.createTextNode(` Errore: ${err.message}`));
        }
    }

    elements.btnShareTrip.addEventListener('click', openShareModal);

    // --- 12. JOIN FROM URL (?trip=TRIP_ID) ---
    async function checkJoinUrl() {
        const tripId = getTripIdFromUrl();
        if (!tripId) return;

        showToast('⬇️ Caricamento lista condivisa...', 'info');
        try {
            const tripData = await loadTripFromFirebase(tripId);
            const existingEntry = getTripEntry(tripId);
            if (existingEntry && existingEntry.trip && existingEntry.trip.log) {
                tripData.log = mergeLogEntries(existingEntry.trip.log, tripData.log);
            }
            const remoteTs = getRemoteUpdatedAt(tripId) || Date.now();
            if (_identityResolver) resolveIdentityPrompt(null);
            stopListening();
            _syncActive = false;

            const saved = upsertTripInRegistry(tripData, {
                synced: true,
                cloudLinked: true,
                updatedAt: remoteTs,
                setActive: true
            });
            if (saved) {
                // Pulisce il parametro dall'URL
                const url = new URL(window.location.href);
                url.searchParams.delete('trip');
                window.history.replaceState({}, '', url);
                // Avvia il listener in tempo reale
                startRealtimeSync(tripId);
                showToast('✅ Lista condivisa aggiunta! Sincronizzazione attiva.', 'success');
                switchTab('view-dashboard');
                refreshAllViews();
            }
        } catch(err) {
            showToast('Errore caricamento: ' + err.message, 'error');
        }
    }

    checkJoinUrl();
}
