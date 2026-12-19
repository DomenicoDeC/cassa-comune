/**
 * Cassa Comune State Management
 */

export const MAX_LOG_ENTRIES = 500;

export const state = {
    trip: {
        id: null,
        name: '',
        currency: 'EUR',
        budget: null,
        participants: [],  // Array of { id: string, name: string }
        transactions: [],  // Array of { id: string, type: 'expense'|'income', description: string, amount: number, date: string, payerId: string, category: string, splitIds: string[] }
        log: []            // Array of { id: string, action: string, actor: string, summary: string, timestamp: number }
    }
};

const LOG_TX_SEPARATOR = '__';
const SAFE_TX_ID_RE = /^[a-zA-Z0-9_-]{1,42}$/;
const LOG_TX_ID_EXTRACT_RE = /^log_[a-f0-9]{16,32}__([a-zA-Z0-9_-]{1,42})$/;

function generateSecureId(prefix) {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `${prefix}_${crypto.randomUUID()}`;
    }
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
        return `${prefix}_${hex}`;
    }
    throw new Error('Generatore casuale crittografico non disponibile in questo browser.');
}

function generateCompactRandomHex() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID().replace(/-/g, '').toLowerCase();
    }
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    }
    throw new Error('Generatore casuale crittografico non disponibile in questo browser.');
}

function generateLogId(targetId = null) {
    if (typeof targetId === 'string' && SAFE_TX_ID_RE.test(targetId)) {
        const candidate = `log_${generateCompactRandomHex()}${LOG_TX_SEPARATOR}${targetId}`;
        if (candidate.length <= 80) {
            return candidate;
        }
    }
    return generateSecureId('log');
}

function normalizeWhitespace(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
}

export function extractTransactionIdFromLogId(logId) {
    if (typeof logId !== 'string') return null;
    const match = logId.match(LOG_TX_ID_EXTRACT_RE);
    return match ? match[1] : null;
}

export function resolveTransactionForLogEntry(entry, transactions = [], participants = [], formatCurrencyFn = null) {
    if (!entry || typeof entry !== 'object') return null;
    const txList = Array.isArray(transactions) ? transactions : [];
    const action = entry.action;

    const isExpenseAction = action === 'expense_add' || action === 'expense_edit';
    const isIncomeAction = action === 'income_add' || action === 'income_edit';
    if (!isExpenseAction && !isIncomeAction) return null;

    const expectedType = isExpenseAction ? 'expense' : 'income';

    // 1. Exact ID link embedded in log entry ID (no new Firebase field required)
    const embeddedId = extractTransactionIdFromLogId(entry.id);
    if (embeddedId) {
        return txList.find(t => t && t.id === embeddedId && t.type === expectedType) || null;
    }

    // 2. Fallback for legacy v1.0.2 log entries without embedded transaction ID
    if (typeof entry.summary !== 'string' || typeof formatCurrencyFn !== 'function') {
        return null;
    }
    const summaryNorm = normalizeWhitespace(entry.summary);

    if (isExpenseAction) {
        const prefix = action === 'expense_add' ? 'ha aggiunto ' : 'ha modificato ';
        if (!summaryNorm.startsWith(prefix)) return null;
        const rest = summaryNorm.slice(prefix.length);
        const candidates = txList.filter(t => t && t.type === 'expense');

        // Pass A: exact description + formatted amount match
        const exactMatches = candidates.filter(t => {
            const desc = normalizeWhitespace(t.description);
            const amt = normalizeWhitespace(formatCurrencyFn(t.amount));
            return rest === `${desc} ${amt}`;
        });
        if (exactMatches.length > 0) return exactMatches[0];

        // Pass B: unique description match (e.g., expense amount edited later)
        const descMatches = candidates.filter(t => {
            const desc = normalizeWhitespace(t.description);
            return desc.length > 0 && rest.startsWith(`${desc} `);
        });
        if (descMatches.length === 1) return descMatches[0];

        // Prefer longest exact description only if unique at that max length
        if (descMatches.length > 1) {
            const maxLen = Math.max(...descMatches.map(t => normalizeWhitespace(t.description).length));
            const longest = descMatches.filter(t => normalizeWhitespace(t.description).length === maxLen);
            if (longest.length === 1) return longest[0];
        }
        return null;
    }

    // income_add / income_edit
    const prefix = action === 'income_add' ? 'ha registrato versamento ' : 'ha modificato versamento ';
    if (!summaryNorm.startsWith(prefix)) return null;
    const rest = summaryNorm.slice(prefix.length);
    const partList = Array.isArray(participants) ? participants : [];
    const getPayerName = (payerId) => {
        const found = partList.find(p => p && p.id === payerId);
        return found ? normalizeWhitespace(found.name) : 'Sconosciuto';
    };
    const candidates = txList.filter(t => t && t.type === 'income');

    // Pass A: exact formatted amount + payer name
    const exactMatches = candidates.filter(t => {
        const amt = normalizeWhitespace(formatCurrencyFn(t.amount));
        const payerName = getPayerName(t.payerId);
        return rest === `${amt} (${payerName})`;
    });
    if (exactMatches.length > 0) return exactMatches[0];

    // Pass B: unique payer match (e.g., contribution amount edited later)
    const payerMatches = candidates.filter(t => {
        const payerName = getPayerName(t.payerId);
        return rest.endsWith(` (${payerName})`);
    });
    if (payerMatches.length === 1) return payerMatches[0];

    return null;
}

// --- TRIP ACTIONS ---

export function initTrip(name, currency, budget = null) {
    state.trip = {
        id: generateSecureId('trip'),
        name: name.trim(),
        currency: currency,
        budget: budget ? parseFloat(budget) : null,
        participants: [],
        transactions: [],
        log: []
    };
    return state.trip;
}

export function updateTripSettings(name, currency, budget = null) {
    state.trip.name = name.trim();
    state.trip.currency = currency;
    state.trip.budget = budget ? parseFloat(budget) : null;
    return state.trip;
}

export function resetTrip() {
    state.trip = {
        id: null,
        name: '',
        currency: 'EUR',
        budget: null,
        participants: [],
        transactions: [],
        log: []
    };
}

// --- ACTIVITY LOG ACTIONS ---

export function normalizeLogEntries(rawLog) {
    let entries = [];
    if (Array.isArray(rawLog)) {
        entries = rawLog;
    } else if (rawLog && typeof rawLog === 'object') {
        entries = Object.values(rawLog);
    }

    const byId = new Map();
    entries.forEach(entry => {
        if (
            entry &&
            typeof entry === 'object' &&
            typeof entry.id === 'string' &&
            entry.id.length > 0 &&
            typeof entry.action === 'string' &&
            typeof entry.actor === 'string' &&
            typeof entry.summary === 'string' &&
            typeof entry.timestamp === 'number' &&
            Number.isFinite(entry.timestamp)
        ) {
            byId.set(entry.id, {
                id: entry.id,
                action: entry.action,
                actor: entry.actor,
                summary: entry.summary,
                timestamp: entry.timestamp
            });
        }
    });

    return Array.from(byId.values())
        .sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id))
        .slice(0, MAX_LOG_ENTRIES);
}

export function addLogEntry(action, actor, summary, targetId = null) {
    const cleanActor = (actor || '').trim().slice(0, 80);
    const cleanSummary = (summary || '').trim().slice(0, 240);
    if (!cleanActor || !cleanSummary) return null;

    const entry = {
        id: generateLogId(targetId),
        action,
        actor: cleanActor,
        summary: cleanSummary,
        timestamp: Date.now()
    };

    const currentLog = Array.isArray(state.trip.log) ? state.trip.log : [];
    state.trip.log = normalizeLogEntries([entry, ...currentLog]);
    return entry;
}

export function mergeLogEntries(existingLog, incomingLog) {
    return normalizeLogEntries([
        ...(Array.isArray(incomingLog) ? incomingLog : Object.values(incomingLog || {})),
        ...(Array.isArray(existingLog) ? existingLog : Object.values(existingLog || {}))
    ]);
}

// --- PARTICIPANT ACTIONS ---

export function addParticipant(name) {
    const newParticipant = {
        id: 'part_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
        name: name.trim()
    };
    state.trip.participants.push(newParticipant);
    
    // Auto-update splits for existing expenses if wanted, but standard is to keep them.
    return newParticipant;
}

export function deleteParticipant(id) {
    // Remove participant
    state.trip.participants = state.trip.participants.filter(p => p.id !== id);
    
    // Clean up transactions associated
    // 1. Incomes: delete incomes where this participant was the payer
    state.trip.transactions = state.trip.transactions.filter(t => !(t.type === 'income' && t.payerId === id));
    
    // 2. Expenses: 
    // - If they paid: delete the expense or change payer? Better to delete it as it's invalid now.
    // - If they were in splitIds: remove them from splitIds. If splitIds becomes empty, delete the expense.
    state.trip.transactions = state.trip.transactions.filter(t => {
        if (t.type === 'expense') {
            if (t.payerId === id) {
                return false; // delete
            }
            t.splitIds = t.splitIds.filter(sId => sId !== id);
            return t.splitIds.length > 0; // keep only if split list is not empty
        }
        return true;
    });
}

export function renameParticipant(id, newName) {
    const participant = state.trip.participants.find(p => p.id === id);
    if (participant) {
        participant.name = newName.trim();
    }
}

// --- TRANSACTION ACTIONS ---

export function addTransaction({ type, description, amount, date, payerId, category = 'Altro', splitIds = [], originalAmount = null, originalCurrency = null, exchangeRate = null }) {
    const newTransaction = {
        id: 'tx_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
        type, // 'expense' or 'income'
        description: description.trim(),
        amount: parseFloat(amount),
        date,
        payerId, // participantId or 'cassa_comune' (only for expenses)
        category,
        splitIds: type === 'expense' ? splitIds : [], // only expenses have splits
        originalAmount: originalAmount ? parseFloat(originalAmount) : null,
        originalCurrency: originalCurrency || null,
        exchangeRate: exchangeRate ? parseFloat(exchangeRate) : null
    };
    state.trip.transactions.push(newTransaction);
    // Sort transactions by date descending, then by creation time descending
    sortTransactions();
    return newTransaction;
}

export function deleteTransaction(id) {
    state.trip.transactions = state.trip.transactions.filter(t => t.id !== id);
}

export function getTransaction(id) {
    return state.trip.transactions.find(t => t.id === id);
}

export function updateTransaction(id, updatedFields) {
    const txIndex = state.trip.transactions.findIndex(t => t.id === id);
    if (txIndex !== -1) {
        state.trip.transactions[txIndex] = {
            ...state.trip.transactions[txIndex],
            ...updatedFields,
            amount: updatedFields.amount !== undefined ? parseFloat(updatedFields.amount) : state.trip.transactions[txIndex].amount,
            originalAmount: updatedFields.originalAmount !== undefined ? (updatedFields.originalAmount ? parseFloat(updatedFields.originalAmount) : null) : state.trip.transactions[txIndex].originalAmount,
            originalCurrency: updatedFields.originalCurrency !== undefined ? updatedFields.originalCurrency : state.trip.transactions[txIndex].originalCurrency,
            exchangeRate: updatedFields.exchangeRate !== undefined ? (updatedFields.exchangeRate ? parseFloat(updatedFields.exchangeRate) : null) : state.trip.transactions[txIndex].exchangeRate
        };
        sortTransactions();
        return state.trip.transactions[txIndex];
    }
    return null;
}

function sortTransactions() {
    state.trip.transactions.sort((a, b) => {
        const dateA = new Date(a.date);
        const dateB = new Date(b.date);
        if (dateA > dateB) return -1;
        if (dateA < dateB) return 1;
        // If dates are equal, sort by id creation time (newest first)
        return b.id.localeCompare(a.id);
    });
}

// --- CALCULATION ENGINE ---

/**
 * Calculates current cassa comune stats
 */
export function getPotStats() {
    let totalContributions = 0;
    let totalPotExpenses = 0;

    state.trip.transactions.forEach(t => {
        if (t.type === 'income') {
            totalContributions += t.amount;
        } else if (t.type === 'expense' && t.payerId === 'cassa_comune') {
            totalPotExpenses += t.amount;
        }
    });

    return {
        totalContributions,
        totalPotExpenses,
        balance: totalContributions - totalPotExpenses // Current cash in the pot
    };
}

/**
 * Calculates total overall spending of the trip (excluding contributions since they are not expenses,
 * and including both out-of-pocket and pot expenses)
 */
export function getTotalSpent() {
    return state.trip.transactions
        .filter(t => t.type === 'expense')
        .reduce((sum, t) => sum + t.amount, 0);
}

/**
 * Calculates detailed statistics for each participant
 */
export function getParticipantBalances() {
    const balances = {};

    // Initialize all participants
    state.trip.participants.forEach(p => {
        balances[p.id] = {
            id: p.id,
            name: p.name,
            paidOutOfPocket: 0,
            contributedToPot: 0,
            owedAmount: 0,
            netBalance: 0
        };
    });

    // Process transactions
    state.trip.transactions.forEach(t => {
        if (t.type === 'income') {
            // Money contributed to the pot
            if (balances[t.payerId]) {
                balances[t.payerId].contributedToPot += t.amount;
            }
        } else if (t.type === 'expense') {
            // 1. Add to the paid amount of the payer
            if (t.payerId !== 'cassa_comune' && balances[t.payerId]) {
                balances[t.payerId].paidOutOfPocket += t.amount;
            }

            // 2. Add share owed by split participants
            if (t.splitIds && t.splitIds.length > 0) {
                const share = t.amount / t.splitIds.length;
                t.splitIds.forEach(pId => {
                    if (balances[pId]) {
                        balances[pId].owedAmount += share;
                    }
                });
            }
        }
    });

    // Calculate final Net Balance for each person:
    // Net = (Paid Out of Pocket + Contributed to Pot) - Owed Amount
    state.trip.participants.forEach(p => {
        const b = balances[p.id];
        b.netBalance = (b.paidOutOfPocket + b.contributedToPot) - b.owedAmount;
    });

    return balances;
}

// --- DEBT SETTLEMENT OPTIMIZER ---

/**
 * Calculates the optimized list of transfers to settle all debts.
 * Includes the Common Pot as a virtual participant if it has a non-zero balance!
 */
export function calculateTransfers() {
    const balances = getParticipantBalances();
    const potStats = getPotStats();
    
    // List of active participants with their net balances
    const activeBalances = Object.values(balances).map(b => ({
        id: b.id,
        name: b.name,
        type: 'participant',
        net: b.netBalance
    }));

    // If the pot has active cash (contributions > expenses), it represents a liability/creditor.
    // The pot has cash, meaning it holds money that needs to be distributed.
    // Its net balance in the settlement sheet is -potStats.balance (since it must give away its cash).
    // Sum(participant balances) = pot balance.
    // Thus: Sum(participant balances) + (-pot balance) = 0.
    if (Math.abs(potStats.balance) > 0.009) {
        activeBalances.push({
            id: 'cassa_comune',
            name: 'Cassa Comune (Resto)',
            type: 'pot',
            net: -potStats.balance // Negative net balance means it has excess cash that it owes to creditors
        });
    }

    const creditors = [];
    const debtors = [];

    activeBalances.forEach(item => {
        // Use threshold to avoid floating point precision issues
        if (item.net > 0.009) {
            creditors.push({ ...item });
        } else if (item.net < -0.009) {
            debtors.push({ ...item, net: Math.abs(item.net) }); // Store absolute value for convenience
        }
    });

    // Sort creditors descending, debtors descending
    creditors.sort((a, b) => b.net - a.net);
    debtors.sort((a, b) => b.net - a.net);

    const transfers = [];

    let cIdx = 0;
    let dIdx = 0;

    while (cIdx < creditors.length && dIdx < debtors.length) {
        const creditor = creditors[cIdx];
        const debtor = debtors[dIdx];

        const amountToTransfer = Math.min(creditor.net, debtor.net);

        if (amountToTransfer > 0.009) {
            transfers.push({
                from: {
                    id: debtor.id,
                    name: debtor.name,
                    type: debtor.type
                },
                to: {
                    id: creditor.id,
                    name: creditor.name,
                    type: creditor.type
                },
                amount: amountToTransfer
            });
        }

        creditor.net -= amountToTransfer;
        debtor.net -= amountToTransfer;

        if (creditor.net <= 0.009) {
            cIdx++;
        }
        if (debtor.net <= 0.009) {
            dIdx++;
        }
    }

    return transfers;
}

// --- UTILITIES ---

/**
 * Gets spending divided by category
 */
export function getCategorySpending() {
    const categories = {
        'Cibo': 0,
        'Alloggio': 0,
        'Trasporti': 0,
        'Svago': 0,
        'Altro': 0
    };

    state.trip.transactions.forEach(t => {
        if (t.type === 'expense') {
            const cat = t.category || 'Altro';
            if (categories[cat] !== undefined) {
                categories[cat] += t.amount;
            } else {
                categories['Altro'] += t.amount;
            }
        }
    });

    return categories;
}
