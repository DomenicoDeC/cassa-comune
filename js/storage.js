/**
 * Cassa Comune Storage, Multi-List Registry & JSON Import/Export Management
 */

import { state, normalizeLogEntries, resetTrip } from './state.js';

export const STORAGE_KEY = 'cassa_comune_active_trip';
export const TRIPS_REGISTRY_KEY = 'cassa_comune_trips_v1';
export const ACTIVE_TRIP_ID_KEY = 'cassa_comune_active_trip_id';
export const LEGACY_SYNC_TRIP_KEY = 'cassa_comune_sync_trip';

function extractLatestLogTimestamp(trip) {
    if (!trip || !Array.isArray(trip.log) || trip.log.length === 0) return null;
    let maxTs = null;
    for (const entry of trip.log) {
        if (entry && typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)) {
            if (maxTs === null || entry.timestamp > maxTs) {
                maxTs = entry.timestamp;
            }
        }
    }
    return maxTs;
}

function getEmptyRegistry() {
    return Object.create(null);
}

function readRawRegistry() {
    const registry = getEmptyRegistry();
    try {
        const raw = localStorage.getItem(TRIPS_REGISTRY_KEY);
        if (!raw) return registry;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return registry;

        for (const [key, item] of Object.entries(parsed)) {
            if (!item || typeof item !== 'object' || !validateTripSchema(item.trip)) continue;
            const trip = item.trip;
            if (typeof trip.id !== 'string' || !trip.id) continue;
            trip.log = normalizeLogEntries(trip.log);
            registry[trip.id] = {
                trip,
                synced: Boolean(item.synced),
                cloudLinked: item.cloudLinked !== undefined ? Boolean(item.cloudLinked) : Boolean(item.synced),
                updatedAt: (typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt))
                    ? item.updatedAt
                    : extractLatestLogTimestamp(trip)
            };
        }
    } catch (e) {
        console.error('Error reading trips registry:', e);
    }
    return registry;
}

function writeRawRegistry(registry) {
    const plain = {};
    for (const [id, entry] of Object.entries(registry)) {
        plain[id] = entry;
    }
    localStorage.setItem(TRIPS_REGISTRY_KEY, JSON.stringify(plain));
}

function cloneTrip(trip) {
    return JSON.parse(JSON.stringify(trip));
}

/**
 * Ensures any legacy single-trip record in localStorage is migrated into the
 * multi-list registry without duplication or data loss.
 */
export function migrateLegacyTripIfNeeded() {
    const registry = readRawRegistry();
    let changed = false;

    try {
        const legacyRaw = localStorage.getItem(STORAGE_KEY);
        if (legacyRaw) {
            const parsed = JSON.parse(legacyRaw);
            if (validateTripSchema(parsed) && typeof parsed.id === 'string' && parsed.id) {
                parsed.log = normalizeLogEntries(parsed.log);
                const legacySyncedId = localStorage.getItem(LEGACY_SYNC_TRIP_KEY);
                const isLegacySynced = legacySyncedId === parsed.id;

                if (!registry[parsed.id]) {
                    registry[parsed.id] = {
                        trip: parsed,
                        synced: isLegacySynced,
                        cloudLinked: isLegacySynced,
                        updatedAt: extractLatestLogTimestamp(parsed)
                    };
                    changed = true;
                } else if (isLegacySynced && !registry[parsed.id].cloudLinked) {
                    registry[parsed.id].cloudLinked = true;
                    registry[parsed.id].synced = true;
                    changed = true;
                }

                if (!localStorage.getItem(ACTIVE_TRIP_ID_KEY)) {
                    localStorage.setItem(ACTIVE_TRIP_ID_KEY, parsed.id);
                }
            }
        }
    } catch (e) {
        console.error('Error migrating legacy trip:', e);
    }

    if (changed) {
        writeRawRegistry(registry);
    }
    return registry;
}

/**
 * Upserts a trip into the local multi-list registry without duplicating by id.
 */
export function upsertTripInRegistry(trip, options = {}) {
    if (!validateTripSchema(trip) || typeof trip.id !== 'string' || !trip.id) {
        return null;
    }

    const registry = readRawRegistry();
    const existing = registry[trip.id];
    const cleanTrip = cloneTrip(trip);
    cleanTrip.log = normalizeLogEntries(cleanTrip.log);

    const hasUpdatedAtOption = Object.prototype.hasOwnProperty.call(options, 'updatedAt');
    const updatedAt = hasUpdatedAtOption
        ? ((typeof options.updatedAt === 'number' && Number.isFinite(options.updatedAt)) ? options.updatedAt : null)
        : (existing ? existing.updatedAt : extractLatestLogTimestamp(cleanTrip));

    const cloudLinked = options.cloudLinked !== undefined
        ? Boolean(options.cloudLinked)
        : (options.synced === true ? true : (existing ? existing.cloudLinked : false));

    const synced = options.synced !== undefined
        ? Boolean(options.synced)
        : (existing ? existing.synced : false);

    registry[cleanTrip.id] = {
        trip: cleanTrip,
        synced,
        cloudLinked,
        updatedAt
    };

    writeRawRegistry(registry);

    if (options.setActive) {
        state.trip = cloneTrip(cleanTrip);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(cleanTrip));
        localStorage.setItem(ACTIVE_TRIP_ID_KEY, cleanTrip.id);
    }

    return registry[cleanTrip.id];
}

/**
 * Returns the registry entry for a specific trip id.
 */
export function getTripEntry(tripId) {
    if (!tripId) return null;
    const registry = readRawRegistry();
    return registry[tripId] || null;
}

/**
 * Returns all known lists on this device with computed summary fields.
 * Sorted with the active list first, then by updatedAt descending, then name.
 */
export function getAllTripsList() {
    const registry = readRawRegistry();
    const activeId = state.trip && state.trip.id ? state.trip.id : localStorage.getItem(ACTIVE_TRIP_ID_KEY);

    const list = Object.values(registry).map(entry => {
        const trip = entry.trip;
        const participantsCount = Array.isArray(trip.participants) ? trip.participants.length : 0;
        const totalSpent = Array.isArray(trip.transactions)
            ? trip.transactions
                .filter(t => t && t.type === 'expense')
                .reduce((sum, t) => sum + (Number(t.amount) || 0), 0)
            : 0;
        return {
            id: trip.id,
            name: trip.name,
            currency: trip.currency,
            participantsCount,
            totalSpent,
            synced: Boolean(entry.synced),
            cloudLinked: Boolean(entry.cloudLinked),
            updatedAt: entry.updatedAt || null,
            isActive: trip.id === activeId,
            trip
        };
    });

    list.sort((a, b) => {
        if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
        const tsA = typeof a.updatedAt === 'number' ? a.updatedAt : 0;
        const tsB = typeof b.updatedAt === 'number' ? b.updatedAt : 0;
        if (tsA !== tsB) return tsB - tsA;
        return (a.name || '').localeCompare(b.name || '', 'it');
    });

    return list;
}

/**
 * Updates sync metadata for a trip in the local registry.
 */
export function setTripSyncStatus(tripId, synced, options = {}) {
    if (!tripId) return;
    const registry = readRawRegistry();
    const entry = registry[tripId];
    if (!entry) return;

    entry.synced = Boolean(synced);
    if (options.cloudLinked !== undefined) {
        entry.cloudLinked = Boolean(options.cloudLinked);
    } else if (synced) {
        entry.cloudLinked = true;
    }

    if (Object.prototype.hasOwnProperty.call(options, 'updatedAt')) {
        entry.updatedAt = (typeof options.updatedAt === 'number' && Number.isFinite(options.updatedAt))
            ? options.updatedAt
            : entry.updatedAt;
    }

    writeRawRegistry(registry);

    if (state.trip && state.trip.id === tripId) {
        if (entry.cloudLinked) {
            localStorage.setItem(LEGACY_SYNC_TRIP_KEY, tripId);
        } else if (localStorage.getItem(LEGACY_SYNC_TRIP_KEY) === tripId) {
            localStorage.removeItem(LEGACY_SYNC_TRIP_KEY);
        }
    }
}

/**
 * Returns whether a trip is linked to Firebase cloud sync.
 */
export function isTripCloudLinked(tripId) {
    if (!tripId) return false;
    const entry = getTripEntry(tripId);
    if (entry) return Boolean(entry.cloudLinked);
    return localStorage.getItem(LEGACY_SYNC_TRIP_KEY) === tripId;
}

/**
 * Returns whether a trip's last known state is synced with Firebase.
 */
export function isTripSynced(tripId) {
    if (!tripId) return false;
    const entry = getTripEntry(tripId);
    if (entry) return Boolean(entry.synced);
    return localStorage.getItem(LEGACY_SYNC_TRIP_KEY) === tripId;
}

/**
 * Saves current active trip to both legacy active key and multi-list registry.
 */
export function saveTripToStorage(options = {}) {
    if (state.trip && state.trip.id) {
        const hasUpdatedAt = Object.prototype.hasOwnProperty.call(options, 'updatedAt');
        const updatedAt = hasUpdatedAt ? options.updatedAt : Date.now();
        upsertTripInRegistry(state.trip, {
            synced: options.synced,
            cloudLinked: options.cloudLinked,
            updatedAt,
            setActive: true
        });
    } else {
        localStorage.removeItem(STORAGE_KEY);
        localStorage.removeItem(ACTIVE_TRIP_ID_KEY);
    }
}

/**
 * Migrates legacy storage if needed and loads active trip into state.
 * Returns true if an active trip was loaded.
 */
export function loadTripFromStorage() {
    try {
        const registry = migrateLegacyTripIfNeeded();
        let activeId = localStorage.getItem(ACTIVE_TRIP_ID_KEY);

        if (!activeId || !registry[activeId]) {
            const legacyRaw = localStorage.getItem(STORAGE_KEY);
            if (legacyRaw) {
                const parsed = JSON.parse(legacyRaw);
                if (parsed && parsed.id && registry[parsed.id]) {
                    activeId = parsed.id;
                }
            }
        }

        if (!activeId || !registry[activeId]) {
            const entries = Object.values(registry);
            if (entries.length > 0) {
                entries.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
                activeId = entries[0].trip.id;
            }
        }

        if (activeId && registry[activeId]) {
            const chosen = cloneTrip(registry[activeId].trip);
            chosen.log = normalizeLogEntries(chosen.log);
            state.trip = chosen;
            localStorage.setItem(STORAGE_KEY, JSON.stringify(chosen));
            localStorage.setItem(ACTIVE_TRIP_ID_KEY, activeId);
            return true;
        }
    } catch (e) {
        console.error('Error loading trip from storage:', e);
    }
    return false;
}

/**
 * Switches the active trip to another trip stored in the local registry.
 * Returns the activated trip object, or null if not found.
 */
export function switchActiveTrip(tripId) {
    if (!tripId) return null;
    const registry = readRawRegistry();
    const entry = registry[tripId];
    if (!entry) return null;

    const chosen = cloneTrip(entry.trip);
    chosen.log = normalizeLogEntries(chosen.log);
    state.trip = chosen;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(chosen));
    localStorage.setItem(ACTIVE_TRIP_ID_KEY, tripId);
    if (entry.cloudLinked) {
        localStorage.setItem(LEGACY_SYNC_TRIP_KEY, tripId);
    } else if (localStorage.getItem(LEGACY_SYNC_TRIP_KEY) === tripId) {
        localStorage.removeItem(LEGACY_SYNC_TRIP_KEY);
    }
    return chosen;
}

/**
 * Renames a trip in the local registry (and updates state if it is active).
 */
export function renameTripInRegistry(tripId, newName, updatedAt = Date.now()) {
    const cleanName = String(newName || '').trim().slice(0, 120);
    if (!tripId || !cleanName) return null;

    const registry = readRawRegistry();
    const entry = registry[tripId];
    if (!entry) return null;

    entry.trip.name = cleanName;
    entry.updatedAt = updatedAt;
    writeRawRegistry(registry);

    if (state.trip && state.trip.id === tripId) {
        state.trip.name = cleanName;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state.trip));
    }

    return cloneTrip(entry.trip);
}

/**
 * Removes a trip ONLY from this device's local list registry.
 * Never deletes remote Firebase data or actor identity (per-list).
 * If the removed trip was active, switches to another saved trip or resets state.
 */
export function removeTripFromDevice(tripId) {
    const registry = readRawRegistry();
    if (!tripId || !registry[tripId]) {
        return { removed: false, wasActive: false, nextActiveTripId: state.trip.id || null, remainingCount: Object.keys(registry).length };
    }

    const wasActive = state.trip && state.trip.id === tripId;
    delete registry[tripId];
    writeRawRegistry(registry);

    if (localStorage.getItem(LEGACY_SYNC_TRIP_KEY) === tripId) {
        localStorage.removeItem(LEGACY_SYNC_TRIP_KEY);
    }

    const remainingEntries = Object.values(registry);
    remainingEntries.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    let nextActiveTripId = state.trip && state.trip.id ? state.trip.id : null;

    if (wasActive || localStorage.getItem(ACTIVE_TRIP_ID_KEY) === tripId) {
        if (remainingEntries.length > 0) {
            const next = cloneTrip(remainingEntries[0].trip);
            next.log = normalizeLogEntries(next.log);
            state.trip = next;
            nextActiveTripId = next.id;
            localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
            localStorage.setItem(ACTIVE_TRIP_ID_KEY, next.id);
            if (remainingEntries[0].cloudLinked) {
                localStorage.setItem(LEGACY_SYNC_TRIP_KEY, next.id);
            }
        } else {
            resetTrip();
            nextActiveTripId = null;
            localStorage.removeItem(STORAGE_KEY);
            localStorage.removeItem(ACTIVE_TRIP_ID_KEY);
        }
    }

    return {
        removed: true,
        wasActive,
        nextActiveTripId,
        remainingCount: remainingEntries.length
    };
}

/**
 * Clears active trip pointer from local storage (does not erase other saved lists)
 */
export function clearTripStorage() {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(ACTIVE_TRIP_ID_KEY);
}

/**
 * Exports current trip state as a downloadable JSON file
 */
export function exportTripAsJSON() {
    if (!state.trip.id) return;

    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(state.trip, null, 2));
    const downloadAnchor = document.createElement('a');

    const dateStr = new Date().toISOString().slice(0, 10);
    const sanitizedTitle = state.trip.name.toLowerCase().replace(/[^a-z0-9]/g, '_');

    downloadAnchor.setAttribute("href", dataStr);
    downloadAnchor.setAttribute("download", `cassa_comune_${sanitizedTitle}_${dateStr}.json`);
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();
}

/**
 * Imports a trip from a JSON string. Validates schema, upserts into registry and sets active.
 */
export function importTripFromJSON(jsonString, options = {}) {
    try {
        const parsed = JSON.parse(jsonString);
        if (validateTripSchema(parsed)) {
            parsed.log = normalizeLogEntries(parsed.log);
            const existing = getTripEntry(parsed.id);
            const updatedAt = options.updatedAt !== undefined
                ? options.updatedAt
                : (extractLatestLogTimestamp(parsed) || Date.now());
            const cloudLinked = options.cloudLinked !== undefined
                ? Boolean(options.cloudLinked)
                : (existing ? existing.cloudLinked : false);
            const synced = options.synced !== undefined
                ? Boolean(options.synced)
                : (existing ? existing.synced : false);

            upsertTripInRegistry(parsed, {
                synced,
                cloudLinked,
                updatedAt,
                setActive: true
            });
            return true;
        } else {
            throw new Error("Il file caricato non corrisponde al formato richiesto.");
        }
    } catch (e) {
        console.error("Error importing trip from JSON:", e);
        throw e;
    }
}

/**
 * Validates that the loaded object follows the expected trip schema
 */
export function validateTripSchema(obj) {
    if (!obj || typeof obj !== 'object') return false;

    const hasRequiredFields = 'id' in obj && 'name' in obj && 'currency' in obj && 'participants' in obj && 'transactions' in obj;
    if (!hasRequiredFields) return false;

    const validParticipants = Array.isArray(obj.participants) && obj.participants.every(p => p && typeof p === 'object' && 'id' in p && 'name' in p);
    if (!validParticipants) return false;

    const validTransactions = Array.isArray(obj.transactions) && obj.transactions.every(t => {
        if (!t || typeof t !== 'object') return false;
        const baseFields = 'id' in t && 'type' in t && 'description' in t && 'amount' in t && 'date' in t && 'payerId' in t;
        if (!baseFields) return false;

        if (t.type !== 'expense' && t.type !== 'income') return false;
        if (t.type === 'expense' && !Array.isArray(t.splitIds)) return false;

        return true;
    });
    if (!validTransactions) return false;

    if (obj.log !== undefined && obj.log !== null) {
        const logList = Array.isArray(obj.log) ? obj.log : (typeof obj.log === 'object' ? Object.values(obj.log) : null);
        if (!logList) return false;
        const validLog = logList.every(entry =>
            entry &&
            typeof entry === 'object' &&
            typeof entry.id === 'string' &&
            typeof entry.action === 'string' &&
            typeof entry.actor === 'string' &&
            typeof entry.summary === 'string' &&
            typeof entry.timestamp === 'number'
        );
        if (!validLog) return false;
    }

    return true;
}
