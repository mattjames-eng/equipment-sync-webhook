/**
 * Flex Quote -> monday.com Project Sync + Google Drive Folder Creation
 *
 * This endpoint handles the entire creation and relationship binding loop
 * in a single operational step to bypass background automation delays.
 *
 * Creates Google Drive folder structure for each project
 * Writes all three Flex UUIDs (Event Folder, Quote, Equipment List) at creation time
 *
 * Workflow:
 * 1. Safely queries Flex via GET /api/search layout guidelines
 * 2. Classifies search results to extract all three UUIDs (Event Folder, Quote, Equip List)
 * 3. Fetches field parameters using precise comma-separated codeList entries
 * 4. Extracts clean contact UUID strings, filtering out literal key titles
 * 5. Resolves human-readable text identities via /api/contact/{uuid}/identity
 * 6. Matches names against the monday Contacts board and links relations inline
 * 7. SEARCHES for existing project by Flex QUOTE NUMBER to prevent duplicates
 * 8. Updates existing project OR creates new one - keyed by quote, NOT event folder
 * 9. Drive folder creation is handled by ?action=create-folder (called from Vibe app)
 *
 * Architecture:
 *   Projects are ONLY created from quotes. One quote = one project.
 *   Multiple quotes can share the same event folder UUID (same event, different scopes).
 *   ?action=create-folder creates the Flex event folder + Google Drive folder structure,
 *   then propagates dates/Drive link to any quote-based projects that already exist.
 *
 * Duplicate protection (registry rows and projects):
 *   - A failed lookup is never treated as "not found". Registry lookups return
 *     { lookupFailed: true } and project lookups do the same; nothing is created then.
 *   - Creates for the same event folder / quote run one at a time inside this process.
 *   - After every create the code looks again. If an older twin exists, the newer
 *     row deletes itself, so the lowest item id always wins (this also covers
 *     overlapping runs on different serverless instances).
 *   - The quote sync renames the registry row AND its Google Drive folder to the current
 *     Flex folder name, and seeds new registry rows with the folder name (not the quote name).
 *   - Drive folders are only renamed when they sit inside the projects Drive folder, are not
 *     trashed, and no other folder there already has the target name.
 *
 * Author: Matt James, Antic Studios
 */

const MONDAY_API_URL = 'https://api.monday.com/v2';
const MONDAY_API_KEY = process.env.MONDAY_API_KEY;

const FLEX_BASE_URL = process.env.FLEX_BASE_URL || 'https://anticstudios.flexrentalsolutions.com/f5';
const FLEX_API_KEY  = process.env.FLEX_API_KEY_QUOTES || process.env.FLEX_API_KEY;

const PROJECTS_BOARD_ID        = '18415679761';
const CONTACTS_BOARD_ID        = '18415573401';
const EVENT_FOLDER_REGISTRY_ID = '18423176877'; // Event Folder Registry board

// Registry column IDs (Event Folder Registry board - 18423176877)
const REG_COL_UUID     = 'text_mm5f4g7g';            // Flex Event Folder UUID
const REG_COL_DRIVE    = 'link_mm5fz1b3';            // Google Drive Folder link
const REG_COL_STATUS   = 'color_mm5fp4w3';           // Folder Status
const REG_COL_VENUE    = 'board_relation_mm5gaek9';  // Venue board relation -> Contacts & Companies
const REG_COL_CLIENT   = 'board_relation_mm5g4wtd';  // Client board relation -> Contacts & Companies
const REG_COL_TIMELINE = process.env.EVENT_TIMELINE_COLUMN_ID || 'timerange_mm9qzdjh'; // Event Timeline
const REG_GROUP_ACTIVE = 'group_mm5fc60c';           // Active Events group

const EVENT_TIMELINE_BACKFILL_SECRET = process.env.EVENT_TIMELINE_BACKFILL_SECRET || null;
const BACKFILL_PLAN_TTL_MS           = 30 * 60 * 1000; // 30 minutes

// Pause before re-checking for a twin row, so monday's search index can catch up
const DUPLICATE_RECHECK_DELAY_MS = 1200;

const GOOGLE_APPS_SCRIPT_URL     = process.env.GOOGLE_APPS_SCRIPT_URL   || null;
const GOOGLE_SERVICE_ACCOUNT_KEY = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_2 || process.env.GOOGLE_SERVICE_ACCOUNT_KEY || null; // JSON string of service account credentials
const FLEX_EVENT_DEFINITION_ID   = process.env.FLEX_EVENT_DEFINITION_ID || null;

// Cached definitionId for Flex event folder lookup (populated on first call)
let _cachedDefinitionId = FLEX_EVENT_DEFINITION_ID;

// ======================================================================
// HELPER: Precision utility to extract true 36-character UUID tokens
// from nested Flex metadata structures
// ======================================================================
function extractContactUuid(obj) {
    if (!obj) return null;
    if (typeof obj === 'string' && obj.trim().length === 36) return obj.trim();
    if (typeof obj === 'object') {
        if (obj.data && typeof obj.data === 'object' && obj.data.id) return obj.data.id.trim();
        if (obj.data && typeof obj.data === 'string' && obj.data.trim().length === 36) return obj.data.trim();
        if (obj.value && typeof obj.value === 'string' && obj.value.trim().length === 36) return obj.value.trim();
        if (obj.id && typeof obj.id === 'string' && obj.id.trim().length === 36) return obj.id.trim();
        for (const key in obj) {
            if (typeof obj[key] === 'string' && obj[key].trim().length === 36) return obj[key].trim();
        }
    }
    return null;
}

// ======================================================================
// HELPER: Global text backup normalization handler
// ======================================================================
function deepExtractName(obj) {
    if (!obj) return null;
    if (typeof obj === 'string') return obj.trim();
    if (Array.isArray(obj)) return deepExtractName(obj[0]);
    if (typeof obj === 'object') {
        if (obj.data && typeof obj.data === 'object') {
            if (obj.data.preferredDisplayString) return String(obj.data.preferredDisplayString).trim();
            if (obj.data.name) return String(obj.data.name).trim();
        }
        if (obj.displayString)            return String(obj.displayString).trim();
        if (obj.preferredDisplayString)   return String(obj.preferredDisplayString).trim();
        if (obj.name)                     return String(obj.name).trim();
        if (obj.value)                    return String(obj.value).trim();
        if (obj.text)                     return String(obj.text).trim();
        for (const key in obj) {
            if (key !== 'id' && key !== 'fieldType' && typeof obj[key] === 'string' && obj[key].trim().length > 0) {
                return obj[key].trim();
            }
        }
    }
    return null;
}

// ======================================================================
// HELPER: Extract numeric value from Flex ElementHeaderDataPoint wrapper
// ======================================================================
function extractFlexNumericValue(obj) {
    if (!obj) return 0;
    if (typeof obj === 'number') return obj;
    if (typeof obj === 'string') return parseFloat(obj) || 0;
    if (typeof obj === 'object' && obj.data !== undefined) {
        return typeof obj.data === 'number' ? obj.data : parseFloat(obj.data) || 0;
    }
    return 0;
}

// ======================================================================
// HELPER: Collapse whitespace so names compare cleanly
// ======================================================================
function normName(s) {
    return String(s ?? '').replace(/\s+/g, ' ').trim();
}

// ======================================================================
// HELPER: Sleep + retry Flex HTTP 520 / transient errors with backoff
// ======================================================================
function sleepMs(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchFlexWithRetry(url, { maxRetries = 4, baseDelayMs = 600 } = {}) {
    const retryableStatuses = new Set([429, 500, 502, 503, 504, 520, 522, 524]);
    let lastErr = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const res = await fetch(url, {
                headers: {
                    'X-Auth-Token': FLEX_API_KEY,
                    'Accept': 'application/json',
                },
            });

            if (res.ok) return res;

            const bodyPreview = (await res.text().catch(() => '')).slice(0, 240);
            const err = new Error(`Flex HTTP ${res.status}${bodyPreview ? `: ${bodyPreview}` : ''}`);
            err.status = res.status;

            if (!retryableStatuses.has(res.status) || attempt === maxRetries) {
                throw err;
            }
            lastErr = err;
        } catch (e) {
            const isRetryable = retryableStatuses.has(e?.status) || e?.name === 'TypeError' || /fetch failed|network|timeout|520/i.test(e?.message || '');
            if (!isRetryable || attempt === maxRetries) throw e;
            lastErr = e;
        }

        const jitter = Math.floor(Math.random() * 250);
        const delay = baseDelayMs * Math.pow(2, attempt) + jitter;
        console.warn(`[backfill-timelines] Transient Flex error (${lastErr?.message}) - retry ${attempt + 1}/${maxRetries} in ${delay}ms`);
        await sleepMs(delay);
    }

    throw lastErr || new Error('Flex request failed after retries');
}

// ======================================================================
// HELPER: Normalize Flex date field to YYYY-MM-DD
// ======================================================================
function extractIsoDate(fieldVal) {
    if (!fieldVal) return null;
    const raw = deepExtractName(fieldVal) || (typeof fieldVal === 'object' ? (fieldVal.data || fieldVal.date || fieldVal.value || null) : null);
    if (!raw) return null;
    const str = String(raw).trim();
    const match = str.match(/(\d{4}-\d{2}-\d{2})/);
    if (!match) return null;
    const parsed = new Date(`${match[1]}T00:00:00.000Z`);
    return Number.isNaN(parsed.getTime()) ? null : match[1];
}

function buildOrderedTimelineRange(startRaw, endRaw) {
    const startIso = extractIsoDate(startRaw);
    const endIso = extractIsoDate(endRaw);
    if (!startIso || !endIso) return null;
    return {
        from: startIso <= endIso ? startIso : endIso,
        to: startIso <= endIso ? endIso : startIso,
    };
}

// ======================================================================
// HELPER: Sign & verify 30-minute dry-run plan token
// ======================================================================
async function signBackfillPlan(payloadObj) {
    const { createHmac } = await import('node:crypto');
    const encodedPayload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const sig = createHmac('sha256', EVENT_TIMELINE_BACKFILL_SECRET).update(encodedPayload).digest('base64url');
    return `${encodedPayload}.${sig}`;
}

async function verifyBackfillPlan(planToken) {
    if (!planToken || typeof planToken !== 'string' || !planToken.includes('.')) {
        return { valid: false, reason: 'Missing or malformed signed plan token' };
    }
    const [encodedPayload, sig] = planToken.split('.');
    const { createHmac, timingSafeEqual } = await import('node:crypto');
    const expectedSig = createHmac('sha256', EVENT_TIMELINE_BACKFILL_SECRET).update(encodedPayload).digest('base64url');

    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
        return { valid: false, reason: 'Invalid plan signature' };
    }

    let parsed = null;
    try {
        parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    } catch {
        return { valid: false, reason: 'Corrupt plan payload' };
    }

    if (!parsed?.exp || Date.now() > parsed.exp) {
        return { valid: false, reason: 'Signed plan expired (> 30 minutes)' };
    }

    return { valid: true, plan: parsed };
}

function getProvidedSecret(req) {
    const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
    if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
        return authHeader.slice(7).trim();
    }
    const customHeader = req.headers?.['x-backfill-secret'] || req.headers?.['X-Backfill-Secret'];
    return typeof customHeader === 'string' ? customHeader.trim() : '';
}

// ======================================================================
// HELPER: One monday GraphQL call. Throws on HTTP or GraphQL errors, so a
// failure can never be mistaken for "nothing found".
// ======================================================================
async function mondayRequest(query) {
    const res = await fetch(MONDAY_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': MONDAY_API_KEY },
        body: JSON.stringify({ query }),
    });
    const data = await res.json();
    if (data.errors) throw new Error(JSON.stringify(data.errors));
    if (!data.data) throw new Error('monday returned no data');
    return data.data;
}

// ======================================================================
// HELPER: Run async work one at a time per key, inside this process.
// (Overlapping runs on other serverless instances are caught by the
// post-create duplicate checks further down.)
// ======================================================================
const _locks = new Map();

async function withLock(key, fn) {
    const previous = _locks.get(key) || Promise.resolve();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const chain = previous.then(() => gate);
    _locks.set(key, chain);
    await previous;
    try {
        return await fn();
    } finally {
        release();
        if (_locks.get(key) === chain) _locks.delete(key);
    }
}

// ======================================================================
// HELPER: Resolves a raw contact UUID to a human-readable name string
// via Flex Identity Dictionary
// ======================================================================
async function fetchContactNameFromFlex(uuid, fallbackDefault) {
    if (!uuid) return fallbackDefault;
    try {
        const res = await fetch(`${FLEX_BASE_URL}/api/contact/${uuid}/identity`, {
            headers: { 'X-Auth-Token': FLEX_API_KEY, 'Accept': 'application/json' }
        });
        if (res.ok) {
            const identityData = await res.json();
            return identityData.name || identityData.preferredDisplayString || fallbackDefault;
        }
    } catch (e) {
        console.log(`Identity lookup bypassed for contact UUID: ${uuid}`);
    }
    return fallbackDefault;
}

// ======================================================================
// HELPER: Find monday.com user by email address
// ======================================================================
async function findMondayUserByEmail(email) {
    if (!email) return null;
    try {
        const response = await fetch(MONDAY_API_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': MONDAY_API_KEY },
            body: JSON.stringify({ query: `query { users(emails: ["${email}"]) { id email } }` })
        });
        const result = await response.json();
        return result.data?.users?.[0]?.id || null;
    } catch (e) {
        console.log(`Monday user lookup failed for: ${email}`);
        return null;
    }
}

// ======================================================================
// HELPER: Find contact in monday Contacts board
// Primary:  match by Flex Contact UUID (text_mm56w1vz) - exact, instant
// Fallback: name match - for contacts not yet synced from Flex
// ======================================================================
async function findContactByFlexUuid(flexUuid, nameFallback) {
    // Primary: UUID match via Flex Contact ID column
    if (flexUuid) {
        try {
            const response = await fetch(MONDAY_API_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': MONDAY_API_KEY },
                body: JSON.stringify({ query: `query { items_page_by_column_values(limit: 5, board_id: ${CONTACTS_BOARD_ID}, columns: [{ column_id: "text_mm56w1vz", column_values: ["${flexUuid}"] }]) { items { id name } } }` })
            });
            const result = await response.json();
            const items = result.data?.items_page_by_column_values?.items || [];
            if (items.length > 0) {
                console.log(`Contact matched by Flex UUID: "${items[0].name}" (${flexUuid})`);
                return items[0].id;
            }
        } catch (e) {
            console.warn(`UUID contact lookup failed for ${flexUuid}:`, e.message);
        }
    }

    // Fallback: name match via items_page_by_column_values on the name column.
    // More reliable than full-text search (query_params term) which can miss exact
    // company names depending on monday's search indexing.
    if (!nameFallback || nameFallback.trim() === '' || nameFallback.includes('Unknown')) return null;
    const safeName = nameFallback.trim();
    console.log(`UUID miss - falling back to name lookup for: "${safeName}"`);
    try {
        const response = await fetch(MONDAY_API_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': MONDAY_API_KEY },
            body: JSON.stringify({ query: `query { items_page_by_column_values(limit: 5, board_id: ${CONTACTS_BOARD_ID}, columns: [{ column_id: "name", column_values: ["${safeName.replace(/"/g, '\\"')}"] }]) { items { id name } } }` })
        });
        const result = await response.json();
        const items = result.data?.items_page_by_column_values?.items || [];
        const exactMatch = items.find(item => item.name.trim().toLowerCase() === safeName.toLowerCase());
        if (exactMatch) {
            console.log(`Contact matched by name fallback: "${exactMatch.name}"`);
            return exactMatch.id;
        }
    } catch (e) {
        console.error('Name fallback contact lookup failed:', e);
    }

    return null;
}

// ======================================================================
// HELPER: Search for existing project(s) by Flex quote number.
// Returns { itemId, ids, count, lookupFailed }.
//   - itemId is the OLDEST matching project (lowest id), or null if none.
//   - lookupFailed is true when monday could not be asked or answered with an
//     error. Callers must NOT create a project in that case.
// ======================================================================
async function findExistingProjectByFlexNumber(flexNumber) {
    if (!flexNumber) return { itemId: null, ids: [], count: 0, lookupFailed: false };
    console.log(`Checking for existing project with Flex number: "${flexNumber}"`);

    const query = `query {
        items_page_by_column_values(
            limit: 25,
            board_id: ${PROJECTS_BOARD_ID},
            columns: [
                {
                    column_id: "text_mm3x2yr6",
                    column_values: ["${String(flexNumber).replace(/"/g, '\\"')}"]
                }
            ]
        ) {
            items {
                id
                name
            }
        }
    }`;

    try {
        const data = await mondayRequest(query);
        const items = (data?.items_page_by_column_values?.items || [])
            .slice()
            .sort((a, b) => Number(a.id) - Number(b.id));
        const ids = items.map(i => String(i.id));

        if (items.length > 1) {
            console.warn(`[projects] ${items.length} projects already share Flex number "${flexNumber}": ${ids.join(', ')} - using oldest ${ids[0]}`);
        }
        if (items.length > 0) {
            console.log(`Found existing project: "${items[0].name}" (ID: ${items[0].id})`);
            return { itemId: ids[0], ids, count: items.length, lookupFailed: false };
        }

        console.log('No existing project found - will create new');
        return { itemId: null, ids: [], count: 0, lookupFailed: false };
    } catch (e) {
        console.error('Duplicate check failed:', e.message);
        return { itemId: null, ids: [], count: 0, lookupFailed: true, error: e.message };
    }
}

// ======================================================================
// HELPER: After creating a project, look again. If an older project with the
// same Flex number exists, delete the new one so the lowest id wins.
// Returns { winnerId, removed }.
// ======================================================================
async function removeIfDuplicateProject(flexNumber, myId) {
    const mine = String(myId);
    try {
        await sleepMs(DUPLICATE_RECHECK_DELAY_MS);
        const found = await findExistingProjectByFlexNumber(flexNumber);
        if (found.lookupFailed) return { winnerId: mine, removed: false };

        const older = found.ids.filter(id => Number(id) < Number(mine));
        if (older.length === 0) return { winnerId: mine, removed: false };

        const winnerId = older[0];
        await mondayRequest(`mutation { delete_item(item_id: ${mine}) { id } }`);
        console.warn(`[projects] Duplicate project ${mine} for Flex number "${flexNumber}" removed - keeping older ${winnerId}`);
        return { winnerId, removed: true };
    } catch (e) {
        console.warn(`[projects] Duplicate re-check failed for ${mine}: ${e.message}`);
        return { winnerId: mine, removed: false };
    }
}
// ======================================================================
// HELPER: Get a short-lived Google OAuth2 access token from a
// service account JSON key using the JWT Bearer flow.
// No external libraries - pure fetch + built-in crypto.
// ======================================================================
async function getGoogleAccessToken() {
    if (!GOOGLE_SERVICE_ACCOUNT_KEY) throw new Error('GOOGLE_SERVICE_ACCOUNT_KEY env var not set');
    const key     = JSON.parse(GOOGLE_SERVICE_ACCOUNT_KEY);
    const scope   = 'https://www.googleapis.com/auth/drive';
    const now     = Math.floor(Date.now() / 1000);
    const header  = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claim   = Buffer.from(JSON.stringify({
        iss: key.client_email, scope, aud: 'https://oauth2.googleapis.com/token',
        exp: now + 3600, iat: now,
    })).toString('base64url');

    // Sign with RS256 using the service account private key
    const { createSign } = await import('node:crypto');
    const sign    = createSign('RSA-SHA256');
    sign.update(`${header}.${claim}`);
    const sig     = sign.sign(key.private_key, 'base64url');
    const jwt     = `${header}.${claim}.${sig}`;

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`,
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) throw new Error(`Token exchange failed: ${JSON.stringify(tokenData)}`);
    return tokenData.access_token;
}

// ======================================================================
// HELPER: Recursively copies all files and subfolders from a Drive
// source folder into a destination folder - mirrors GAS copyFolderContents.
// Siblings are processed in parallel (Promise.all) for speed.
// ======================================================================
async function _copyDriveFolderContents(sourceFolderId, destFolderId, authHeaders) {
    const BASE = 'https://www.googleapis.com/drive/v3';
    const subfolderMap = {}; // name -> new folder ID for top-level subfolders

    // List all direct children of source (files + subfolders)
    const q   = encodeURIComponent(`'${sourceFolderId}' in parents and trashed = false`);
    const listRes = await fetch(
        `${BASE}/files?q=${q}&fields=files(id,name,mimeType)&supportsAllDrives=true&includeItemsFromAllDrives=true&pageSize=100`,
        { headers: authHeaders }
    );
    const { files = [] } = await listRes.json();

    await Promise.all(files.map(async child => {
        if (child.mimeType === 'application/vnd.google-apps.folder') {
            // Create matching subfolder, then recurse
            const subRes = await fetch(`${BASE}/files?supportsAllDrives=true&fields=id`, {
                method:  'POST',
                headers: authHeaders,
                body:    JSON.stringify({
                    name:     child.name,
                    mimeType: 'application/vnd.google-apps.folder',
                    parents:  [destFolderId],
                }),
            });
            const sub = await subRes.json();
            if (sub.id) {
                subfolderMap[child.name] = sub.id; // capture top-level subfolder
                console.log(`  Created subfolder: ${child.name} (${sub.id})`);
                await _copyDriveFolderContents(child.id, sub.id, authHeaders);
            }
        } else {
            // Copy file into destination
            await fetch(`${BASE}/files/${child.id}/copy?supportsAllDrives=true`, {
                method:  'POST',
                headers: authHeaders,
                body:    JSON.stringify({ name: child.name, parents: [destFolderId] }),
            });
            console.log(`  Copied file: ${child.name}`);
        }
    }));

    return subfolderMap;
}

// ======================================================================
// HELPER: Look up an event folder in the Event Folder Registry board
// by its Flex Event Folder UUID.
//
// Returns:
//   null                                   - looked, and there is no row
//   { lookupFailed: true, error }          - could not look; callers must NOT create a row
//   { itemId, driveUrl, driveFolderName,   - the row to use. When duplicates
//     duplicateIds, lookupFailed: false }    exist, the one with a Drive link
//                                            wins, then the oldest (lowest id).
// ======================================================================
async function findRegistryEntry(flexEventFolderUUID) {
    if (!flexEventFolderUUID) return null;
    try {
        const query = `query {
            items_page_by_column_values(
                limit: 25,
                board_id: ${EVENT_FOLDER_REGISTRY_ID},
                columns: [{ column_id: "${REG_COL_UUID}", column_values: ["${flexEventFolderUUID}"] }]
            ) {
                items {
                    id
                    name
                    state
                    group { id }
                    column_values(ids: ["${REG_COL_DRIVE}"]) { id text value }
                }
            }
        }`;
        const data  = await mondayRequest(query);
        const items = (data?.items_page_by_column_values?.items || [])
            .filter(i => !i.state || i.state === 'active');
        if (items.length === 0) return null;

        const rows = items.map(item => {
            const driveCol = item.column_values?.find(c => c.id === REG_COL_DRIVE);
            let driveUrl   = null;
            if (driveCol?.value) {
                try { driveUrl = JSON.parse(driveCol.value)?.url || driveCol.text || null; } catch { driveUrl = driveCol.text || null; }
            }
            return { itemId: String(item.id), name: item.name, driveUrl, groupId: item.group?.id || null };
        });

        // Winner: has a Drive link first, then lowest id
        rows.sort((a, b) => {
            if (!!a.driveUrl !== !!b.driveUrl) return a.driveUrl ? -1 : 1;
            return Number(a.itemId) - Number(b.itemId);
        });

        const winner = rows[0];
        const duplicateIds = rows.slice(1).map(r => r.itemId);
        if (duplicateIds.length > 0) {
            console.warn(`[registry] ${rows.length} rows share folder UUID ${flexEventFolderUUID}: using ${winner.itemId}, extras: ${duplicateIds.join(', ')}`);
        }
        console.log(`[registry] Found entry for UUID ${flexEventFolderUUID}: "${winner.name}" | drive: ${winner.driveUrl || 'no link yet'}`);
        return {
            itemId: winner.itemId,
            driveUrl: winner.driveUrl,
            driveFolderName: winner.name,
            groupId: winner.groupId,
            duplicateIds,
            lookupFailed: false,
        };
    } catch (e) {
        console.warn(`[registry] Lookup failed for ${flexEventFolderUUID}: ${e.message}`);
        return { lookupFailed: true, error: e.message };
    }
}

// ======================================================================
// HELPER: Write (create or update) an entry in the Event Folder
// Registry board. Pass itemId to update an existing row, or null
// to create a new one.
//
// Updating the name: the item NAME is only changed when `eventName` is passed
// and `renameExisting` is true.
// `skipStatus` leaves Folder Status alone (used when refreshing an existing row).
// ======================================================================
async function writeRegistryEntry({ itemId, eventName, flexEventFolderUUID, driveUrl, mondayClientId, mondayVenueId, timelineRange, renameExisting = false, skipStatus = false }) {
    const colValues = {
        [REG_COL_UUID]:   flexEventFolderUUID || '',
    };
    if (!skipStatus) colValues[REG_COL_STATUS] = { label: driveUrl ? 'Active' : 'No Drive Folder' };
    if (driveUrl)      colValues[REG_COL_DRIVE] = { url: driveUrl, text: 'Google Drive Folder' };
    if (mondayClientId) colValues[REG_COL_CLIENT] = { item_ids: [parseInt(mondayClientId, 10)] };
    if (mondayVenueId)  colValues[REG_COL_VENUE]  = { item_ids: [parseInt(mondayVenueId,  10)] };
    if (timelineRange?.from && timelineRange?.to) {
        colValues[REG_COL_TIMELINE] = { from: timelineRange.from, to: timelineRange.to };
    }
    if (itemId && renameExisting && normName(eventName)) {
        colValues.name = normName(eventName);
    }

    try {
        if (itemId) {
            // Update existing row
            const mutation = `mutation {
                change_multiple_column_values(
                    board_id:      ${EVENT_FOLDER_REGISTRY_ID},
                    item_id:       ${itemId},
                    column_values: ${JSON.stringify(JSON.stringify(colValues))}
                ) { id }
            }`;
            await mondayRequest(mutation);
            console.log(`[registry] Updated entry ${itemId} for "${eventName}"`);
            return itemId;
        } else {
            // Create new row
            const mutation = `mutation {
                create_item(
                    board_id:      ${EVENT_FOLDER_REGISTRY_ID},
                    group_id:      "${REG_GROUP_ACTIVE}",
                    item_name:     ${JSON.stringify(eventName || 'Unnamed Event')},
                    column_values: ${JSON.stringify(JSON.stringify(colValues))}
                ) { id }
            }`;
            const data  = await mondayRequest(mutation);
            const newId = data?.create_item?.id;
            console.log(`[registry] Created registry entry ${newId} for "${eventName}"`);
            return newId;
        }
    } catch (e) {
        console.warn(`[registry] Write failed for "${eventName}": ${e.message}`);
        return null;
    }
}

// ======================================================================
// HELPER: After creating a registry row, look again. If an older row for the
// same folder UUID exists, delete the new one so the lowest id wins.
// Returns { winnerId, removed }.
// ======================================================================
async function removeIfDuplicateRegistryRow(flexEventFolderUUID, myId) {
    const mine = String(myId);
    try {
        await sleepMs(DUPLICATE_RECHECK_DELAY_MS);
        const query = `query {
            items_page_by_column_values(
                limit: 25,
                board_id: ${EVENT_FOLDER_REGISTRY_ID},
                columns: [{ column_id: "${REG_COL_UUID}", column_values: ["${flexEventFolderUUID}"] }]
            ) { items { id state } }
        }`;
        const data = await mondayRequest(query);
        const ids  = (data?.items_page_by_column_values?.items || [])
            .filter(i => !i.state || i.state === 'active')
            .map(i => String(i.id));

        const older = ids.filter(id => Number(id) < Number(mine)).sort((a, b) => Number(a) - Number(b));
        if (older.length === 0) return { winnerId: mine, removed: false };

        await mondayRequest(`mutation { delete_item(item_id: ${mine}) { id } }`);
        console.warn(`[registry] Duplicate row ${mine} for folder ${flexEventFolderUUID} removed - keeping older ${older[0]}`);
        return { winnerId: older[0], removed: true };
    } catch (e) {
        console.warn(`[registry] Duplicate re-check failed for ${mine}: ${e.message}`);
        return { winnerId: mine, removed: false };
    }
}

// ======================================================================
// HELPER: Find-or-create a registry row for a Flex event folder, safely.
//   - one at a time per folder UUID (inside this process)
//   - never creates when the lookup failed
//   - re-checks after creating and removes itself if an older twin exists
//   - when a row already exists and `renameExisting` is true, it is renamed
//     to `eventName` and its timeline / client / venue are refreshed
// Returns { itemId, created, renamed, driveUrl, drive?, skipped?, reason? }.
// `drive` is the Drive folder rename result: { action: none | renamed | skip | error, ... }.
// ======================================================================
async function ensureRegistryEntry({ flexEventFolderUUID, eventName, mondayClientId, mondayVenueId, timelineRange, renameExisting = false }) {
    if (!flexEventFolderUUID) return { itemId: null, created: false, skipped: true, reason: 'no folder UUID' };

    return withLock(`registry:${flexEventFolderUUID}`, async () => {
        const existing = await findRegistryEntry(flexEventFolderUUID);

        if (existing?.lookupFailed) {
            console.warn(`[registry] Not creating a row for ${flexEventFolderUUID}: lookup failed (${existing.error})`);
            return { itemId: null, created: false, skipped: true, reason: 'registry lookup failed' };
        }

        if (existing) {
            // Only refresh rows that sit in the Active group. Archived rows are left as they are.
            if (existing.groupId && existing.groupId !== REG_GROUP_ACTIVE) {
                return { itemId: existing.itemId, created: false, renamed: false, driveUrl: existing.driveUrl, skipped: true, reason: 'row is not in the Active group' };
            }
            const needsRename = renameExisting && normName(eventName) && normName(eventName) !== normName(existing.driveFolderName);
            if (needsRename || timelineRange || mondayClientId || mondayVenueId) {
                await writeRegistryEntry({
                    itemId:              existing.itemId,
                    eventName,
                    flexEventFolderUUID,
                    driveUrl:            existing.driveUrl,
                    mondayClientId,
                    mondayVenueId,
                    timelineRange,
                    renameExisting:      !!needsRename,
                    skipStatus:          true,
                });
            }
            // Keep the Google Drive folder name equal to the Flex folder name.
            // Only when the name really came from Flex (renameExisting), so a fallback name never renames Drive.
            let drive = null;
            if (renameExisting && normName(eventName) && existing.driveUrl) {
                drive = await syncDriveFolderName(existing.driveUrl, eventName);
            }
            return { itemId: existing.itemId, created: false, renamed: !!needsRename, driveUrl: existing.driveUrl, ...(drive ? { drive } : {}) };
        }

        const newId = await writeRegistryEntry({
            itemId: null,
            eventName,
            flexEventFolderUUID,
            driveUrl: null,
            mondayClientId,
            mondayVenueId,
            timelineRange,
        });
        if (!newId) return { itemId: null, created: false, skipped: true, reason: 'registry create failed' };

        const check = await removeIfDuplicateRegistryRow(flexEventFolderUUID, newId);
        if (check.removed) {
            return { itemId: check.winnerId, created: false, deduped: true };
        }
        return { itemId: newId, created: true };
    });
}

// ======================================================================
// HELPER: Search Google Drive for an existing folder by exact name
// within a specific parent folder.
// Returns { id, name, webViewLink } if found, null otherwise.
// ======================================================================
async function findExistingDriveFolder(folderName, parentFolderId, authHeaders) {
    const BASE = 'https://www.googleapis.com/drive/v3';
    // Escape single quotes in folder name for the Drive query
    const safeName = folderName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = encodeURIComponent(
        `name = '${safeName}' and '${parentFolderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
    );
    try {
        const res = await fetch(
            `${BASE}/files?q=${q}&fields=files(id,name,webViewLink)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
            { headers: authHeaders }
        );
        const data = await res.json();
        const files = data.files || [];
        if (files.length > 0) {
            console.log(`  Existing Drive folder found: "${files[0].name}" (${files[0].id})`);
            return files[0];
        }
    } catch (e) {
        console.warn(`Drive folder search failed: ${e.message}`);
    }
    return null;
}

// ======================================================================
// DRIVE FOLDER NAME SYNC
// Keeps the Google Drive folder name equal to the Flex event folder name.
// Safety rules:
//   - only folders that sit directly inside the projects parent folder are renamed
//   - trashed folders are never touched
//   - if another Drive folder in that parent already has the target name, skip
//     (and say so) instead of creating two folders with the same name
//   - folder IDs never change, so every saved Drive link keeps working
// ======================================================================
const DRIVE_PROJECTS_PARENT_ID = '0AAdFvqzEGrPzUk9PVA';
const DRIVE_API_BASE           = 'https://www.googleapis.com/drive/v3';
let _driveTokenCache = { token: null, expiresAt: 0 };

async function getCachedDriveToken() {
    if (_driveTokenCache.token && Date.now() < _driveTokenCache.expiresAt) return _driveTokenCache.token;
    const token = await getGoogleAccessToken();
    _driveTokenCache = { token, expiresAt: Date.now() + 50 * 60 * 1000 };
    return token;
}

function driveFolderIdFromUrl(url) {
    if (!url) return null;
    const m = String(url).match(/\/folders\/([A-Za-z0-9_-]+)/) || String(url).match(/[?&]id=([A-Za-z0-9_-]+)/);
    return m ? m[1] : null;
}

// One listing of every folder inside the projects parent folder.
// Returns { byId: Map(id -> name), idsByName: Map(name -> Set(ids)) }. Throws on any Drive error.
async function listProjectsDriveFolders(headers) {
    const byId = new Map();
    const idsByName = new Map();
    const q = encodeURIComponent("'" + DRIVE_PROJECTS_PARENT_ID + "' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false");
    let pageToken = null;
    do {
        const url = DRIVE_API_BASE + '/files?q=' + q + '&fields=nextPageToken,files(id,name)&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true' + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
        const res  = await fetch(url, { headers });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error('Drive list failed: ' + JSON.stringify(data.error || res.status));
        for (const f of (data.files || [])) {
            byId.set(f.id, f.name);
            if (!idsByName.has(f.name)) idsByName.set(f.name, new Set());
            idsByName.get(f.name).add(f.id);
        }
        pageToken = data.nextPageToken || null;
    } while (pageToken);
    return { byId, idsByName };
}

// Decide what to do for one Drive link. Pure bookkeeping, no Drive writes.
// A planned rename is reserved in the index so two rows pointing at the same folder cannot both rename it.
function planDriveRename(index, driveUrl, newName) {
    const target = normName(newName);
    const folderId = driveFolderIdFromUrl(driveUrl);
    if (!folderId || !target) return { action: 'none', reason: 'no drive link or no name' };
    if (!index.byId.has(folderId)) return { action: 'skip', folderId, reason: 'folder is not inside the projects Drive folder' };
    const oldName = index.byId.get(folderId);
    if (oldName === target) return { action: 'none', folderId, oldName };
    const taken = [...(index.idsByName.get(target) || [])].filter(id => id !== folderId);
    if (taken.length > 0) return { action: 'skip', folderId, oldName, newName: target, reason: 'another Drive folder already has that name' };
    index.idsByName.get(oldName)?.delete(folderId);
    if (!index.idsByName.has(target)) index.idsByName.set(target, new Set());
    index.idsByName.get(target).add(folderId);
    index.byId.set(folderId, target);
    return { action: 'rename', folderId, oldName, newName: target };
}

async function applyDriveRename(headers, folderId, newName) {
    const res  = await fetch(DRIVE_API_BASE + '/files/' + encodeURIComponent(folderId) + '?supportsAllDrives=true&fields=id,name', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ name: newName }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error('Drive rename failed: ' + JSON.stringify(data.error || res.status));
    return data;
}

// Rename ONE Drive folder to match a Flex name. Never throws. Returns { action, ... }.
async function syncDriveFolderName(driveUrl, newName) {
    const target = normName(newName);
    const folderId = driveFolderIdFromUrl(driveUrl);
    if (!folderId || !target) return { action: 'none', reason: 'no drive link or no name' };
    if (!GOOGLE_SERVICE_ACCOUNT_KEY) return { action: 'skip', reason: 'Google credentials are not configured' };
    try {
        const token   = await getCachedDriveToken();
        const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };

        const getRes  = await fetch(DRIVE_API_BASE + '/files/' + encodeURIComponent(folderId) + '?fields=id,name,parents,trashed&supportsAllDrives=true', { headers });
        const folder  = await getRes.json();
        if (!getRes.ok || folder.error) return { action: 'skip', folderId, reason: 'could not read Drive folder (' + (folder.error?.code || getRes.status) + ')' };
        if (folder.trashed) return { action: 'skip', folderId, reason: 'Drive folder is in the trash' };
        if (!(folder.parents || []).includes(DRIVE_PROJECTS_PARENT_ID)) return { action: 'skip', folderId, reason: 'folder is not inside the projects Drive folder' };
        if (folder.name === target) return { action: 'none', folderId, oldName: folder.name };

        const safe = target.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        const q = encodeURIComponent("name = '" + safe + "' and '" + DRIVE_PROJECTS_PARENT_ID + "' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false");
        const dupRes  = await fetch(DRIVE_API_BASE + '/files?q=' + q + '&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true', { headers });
        const dupData = await dupRes.json();
        if (!dupRes.ok || dupData.error) return { action: 'skip', folderId, reason: 'could not check for a name clash' };
        if ((dupData.files || []).some(f => f.id !== folderId)) return { action: 'skip', folderId, oldName: folder.name, newName: target, reason: 'another Drive folder already has that name' };

        await applyDriveRename(headers, folderId, target);
        console.log('[drive-sync] Renamed Drive folder ' + folderId + ': "' + folder.name + '" -> "' + target + '"');
        return { action: 'renamed', folderId, oldName: folder.name, newName: target };
    } catch (e) {
        console.warn('[drive-sync] Drive rename failed for ' + folderId + ': ' + e.message);
        return { action: 'error', folderId, reason: e.message };
    }
}

// ======================================================================
// HELPER: Create Google Drive folder structure for project.
// Mirrors GAS duplicateFolderTree exactly:
//   - copies template folder (1tj247t4cSc4GjAbhdylmjcDhzpgmEuY8) recursively
//   - places result in parent folder (0AAdFvqzEGrPzUk9PVA)
//   - names root folder exactly projectName (same as GAS)
//   - shares with PM as writer
//
// IDEMPOTENT: Checks for an existing folder with the same name in the
// parent before creating. If found, returns the existing folder and
// skips all creation - prevents duplicate Drive folders.
//
// Primary:  direct Drive REST API v3 via service account (faster, no cold-start delay)
// Fallback: Google Apps Script URL if GOOGLE_SERVICE_ACCOUNT_KEY not set
// ======================================================================
async function createProjectFolder(projectName, projectId, clientName, pmEmail) {
    const TEMPLATE_FOLDER_ID = '1tj247t4cSc4GjAbhdylmjcDhzpgmEuY8';
    const PARENT_FOLDER_ID   = '0AAdFvqzEGrPzUk9PVA';
    const BASE               = 'https://www.googleapis.com/drive/v3';

    // Primary path: direct Drive API (fast, no GAS cold start)
    if (GOOGLE_SERVICE_ACCOUNT_KEY) {
        try {
            console.log(`Creating Google Drive folder for: ${projectName} (direct API)`);
            const token   = await getGoogleAccessToken();
            const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

            // IDEMPOTENCY CHECK: return existing folder if it already exists
            const existing = await findExistingDriveFolder(projectName, PARENT_FOLDER_ID, headers);
            if (existing) {
                const folderUrl = existing.webViewLink || `https://drive.google.com/drive/folders/${existing.id}`;
                console.log(`Reusing existing Google Drive folder: ${folderUrl}`);
                return { success: true, folderId: existing.id, folderUrl, folderName: projectName, existing: true };
            }

            // Create root folder named exactly projectName, same as GAS
            const rootRes = await fetch(`${BASE}/files?supportsAllDrives=true&fields=id,webViewLink`, {
                method:  'POST',
                headers,
                body:    JSON.stringify({
                    name:     projectName,
                    mimeType: 'application/vnd.google-apps.folder',
                    parents:  [PARENT_FOLDER_ID],
                }),
            });
            const rootFolder = await rootRes.json();
            if (!rootFolder.id) throw new Error(`Drive create root folder failed: ${JSON.stringify(rootFolder)}`);
            console.log(`  Created root folder: ${projectName}`);

            // Recursively copy template tree into new root folder and capture subfolder IDs
            const subfolderMap = await _copyDriveFolderContents(TEMPLATE_FOLDER_ID, rootFolder.id, headers);
            // Find the Contracts subfolder (starts with [CREW CONTRACTS])
            const contractsSubfolderName = Object.keys(subfolderMap).find(n => n.startsWith('[CREW CONTRACTS]'));
            const contractsFolderId  = contractsSubfolderName ? subfolderMap[contractsSubfolderName] : null;
            const contractsFolderUrl = contractsFolderId ? `https://drive.google.com/drive/folders/${contractsFolderId}` : null;
            if (contractsFolderId) console.log(`  Contracts subfolder captured: ${contractsSubfolderName} (${contractsFolderId})`);

            // Share with PM (writer access), same as GAS shareWithUser
            if (pmEmail) {
                await fetch(`${BASE}/files/${rootFolder.id}/permissions?supportsAllDrives=true`, {
                    method:  'POST',
                    headers,
                    body:    JSON.stringify({ type: 'user', role: 'writer', emailAddress: pmEmail }),
                }).catch(e => console.warn(`Could not share Drive folder with PM: ${e.message}`));
                console.log(`  Shared folder with PM: ${pmEmail}`);
            }

            const folderUrl = rootFolder.webViewLink || `https://drive.google.com/drive/folders/${rootFolder.id}`;
            console.log(`Google Drive folder created: ${folderUrl}`);
            return { success: true, folderId: rootFolder.id, folderUrl, folderName: projectName, contractsFolderId, contractsFolderUrl };

        } catch (e) {
            console.error(`Drive API error: ${e.message}`);
            // Fall through to GAS fallback
        }
    }

    // Fallback path: Google Apps Script (slower, may timeout on cold start)
    if (!GOOGLE_APPS_SCRIPT_URL) {
        console.log('No Drive credentials configured - skipping folder creation');
        return null;
    }

    try {
        console.log(`Creating Google Drive folder for: ${projectName} (GAS fallback)`);
        const response = await fetch(GOOGLE_APPS_SCRIPT_URL, {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ projectName, projectId, clientName, pmEmail }),
        });
        const result = await response.json();
        if (result.success) {
            console.log(`Google Drive folder created: ${result.folderUrl}`);
            return result;
        }
        console.error(`GAS folder creation failed: ${result.error}`);
        return null;
    } catch (e) {
        console.error('Google Drive API error:', e);
        return null;
    }
}

// ======================================================================
// HELPER: Resolve Flex "Event Folder" definitionId
// Calls GET /api/element-definition/enabled-definitions once, caches result.
// Set FLEX_EVENT_DEFINITION_ID env var to skip the lookup entirely.
// ======================================================================
async function resolveEventFolderDefinitionId() {
    if (_cachedDefinitionId) return _cachedDefinitionId;

    console.log('[create-folder] Looking up event folder definition ID...');
    const res = await fetch(`${FLEX_BASE_URL}/api/element-definition/enabled-definitions`, {
        headers: { 'X-Auth-Token': FLEX_API_KEY, 'Accept': 'application/json' }
    });
    if (!res.ok) throw new Error(`Flex element-definition lookup failed: HTTP ${res.status}`);
    const defs = await res.json();

    if (!Array.isArray(defs) || defs.length === 0) {
        throw new Error('No element definitions returned from Flex. Check FLEX_API_KEY.');
    }

    console.log('[create-folder] Available definitions:');
    for (const d of defs) {
        console.log(`  id=${d.id}  code=${d.code}  name="${d.name}"  namePlural="${d.namePlural}"`);
    }

    const EXCLUDE = ['quote', 'equipment', 'crew', 'expense', 'task', 'session', 'manifest'];
    const PREFER  = ['event', 'project', 'folder', 'show'];
    const candidates = defs.filter(d => {
        const h = `${d.name} ${d.namePlural} ${d.code}`.toLowerCase();
        return PREFER.some(x => h.includes(x)) && !EXCLUDE.some(x => h.includes(x));
    });

    const chosen = candidates[0] || defs[0];
    _cachedDefinitionId = chosen.id;
    console.log(`[create-folder] Using definition: id=${chosen.id} name="${chosen.name}"`);
    console.log(`[create-folder] Set FLEX_EVENT_DEFINITION_ID=${chosen.id} to skip this lookup`);
    return _cachedDefinitionId;
}
// ======================================================================
// ACTION HANDLER: ?action=create-folder
// Creates a Flex event folder + Google Drive folder structure.
// Called by the Vibe "Project Setup" app BEFORE a full project exists.
//
// POST /api/create-project-from-quote?action=create-folder
// Body: { projectName, prepDate?, returnDate?, clientName?, venueName?, pmEmail? }
// Response: { ok, flexEventFolderId, flexElementNumber, flexElementName,
//             clientLinked, clientFlexId, driveFolder }
// ======================================================================
async function handleCreateFolder(req, res) {
    const { projectName, prepDate, returnDate, clientName, venueName, pmEmail } = req.body || {};

    if (!projectName?.trim()) {
        return res.status(400).json({ error: 'projectName is required' });
    }
    if (prepDate && !/^\d{4}-\d{2}-\d{2}$/.test(prepDate.trim())) {
        return res.status(400).json({ error: 'prepDate must be YYYY-MM-DD format' });
    }
    if (returnDate && !/^\d{4}-\d{2}-\d{2}$/.test(returnDate.trim())) {
        return res.status(400).json({ error: 'returnDate must be YYYY-MM-DD format' });
    }

    console.log(`\ncreate-folder | "${projectName}" | prep: ${prepDate || 'none'} | return: ${returnDate || 'none'} | client: ${clientName || 'none'} | venue: ${venueName || 'none'} | pm: ${pmEmail || 'none'}`);

    // Resolve definitionId + client UUID + venue UUID in parallel
    const [definitionId, clientUUID, venueUUID] = await Promise.all([
        resolveEventFolderDefinitionId(),
        clientName?.trim() ? resolveClientUUIDByName(clientName.trim()) : Promise.resolve(null),
        venueName?.trim()  ? resolveClientUUIDByName(venueName.trim())  : Promise.resolve(null),
    ]);

    // Build Flex payload - dates must be ISO date-time
    const toFlexDT = (d, hour = 9) => d ? `${d.trim()}T${String(hour).padStart(2, '0')}:00:00.000Z` : null;
    const payload = {
        definitionId,
        name:             projectName.trim(),
        open:             true,
        statusId:         'ddde5e2c-aee7-11df-b8d5-00e08175e43e', // "Inquiry" - matches Flex UI default
        locationId:       '2f49c62c-b139-11df-b8d5-00e08175e43e', // "ANTIC HQ" - required for upcoming schedule visibility
        ...(prepDate   && { plannedStartDate: toFlexDT(prepDate,   9)  }),
        ...(returnDate && { plannedEndDate:   toFlexDT(returnDate, 17) }),
    };
    if (clientUUID) payload.clientId = clientUUID;
    if (venueUUID)  payload.venueId  = venueUUID;

    // POST to Flex /api/element
    console.log('[create-folder] POSTing to Flex /api/element');
    const flexRes = await fetch(`${FLEX_BASE_URL}/api/element`, {
        method: 'POST',
        headers: {
            'X-Auth-Token': FLEX_API_KEY,
            'Accept':       'application/json',
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
    });
    const flexText = await flexRes.text();
    if (!flexRes.ok) throw new Error(`Flex POST /api/element -> HTTP ${flexRes.status}: ${flexText}`);
    const flexData = JSON.parse(flexText);

    // Response is ElementKeyInfo - primary key is elementId
    const elementId     = flexData?.elementId;
    const elementNumber = flexData?.elementNumber || null;
    const elementName   = flexData?.elementName   || projectName.trim();

    if (!elementId) throw new Error(`Flex returned no elementId. Response: ${flexText}`);
    console.log(`[create-folder] Flex element created: ${elementId} (${elementNumber})`);

    let driveFolder    = null;
    let registryItemId = null;
    const timelineRange = buildOrderedTimelineRange(prepDate, returnDate);

    // Resolve client + venue FIRST - needed by registry write AND propagation
    let mondayClientId = null;
    let mondayVenueId  = null;
    [mondayClientId, mondayVenueId] = await Promise.all([
        (clientUUID || clientName?.trim())
            ? findContactByFlexUuid(clientUUID, clientName?.trim() || null)
            : Promise.resolve(null),
        (venueUUID || venueName?.trim())
            ? findContactByFlexUuid(venueUUID, venueName?.trim() || null)
            : Promise.resolve(null),
    ]);
    if (mondayClientId) console.log(`[create-folder] Client resolved to monday contact: ${mondayClientId}`);
    else if (clientName) console.log('[create-folder] Client not found in Contacts board - relation will be empty');
    if (mondayVenueId)  console.log(`[create-folder] Venue resolved to monday contact: ${mondayVenueId}`);
    else if (venueName) console.log('[create-folder] Venue not found in Contacts board - relation will be empty');

    // Registry + Drive work for this folder UUID runs one at a time
    await withLock(`registry:${elementId}`, async () => {
        const existingEntry = await findRegistryEntry(elementId);

        if (existingEntry?.lookupFailed) {
            // Could not check the registry. Do the Drive work (it reuses an existing
            // folder by name) but do NOT write a registry row - a re-run will.
            console.warn(`[create-folder] Registry lookup failed (${existingEntry.error}) - skipping registry write`);
            try {
                driveFolder = await createProjectFolder(projectName.trim(), elementId, clientName || '', pmEmail || '');
            } catch (driveErr) {
                console.warn(`[create-folder] Drive folder skipped: ${driveErr.message}`);
            }
            return;
        }

        if (existingEntry?.driveUrl) {
            // Already in registry with a Drive link - skip creation entirely
            console.log(`[create-folder] Registry hit - reusing existing Drive folder: ${existingEntry.driveUrl}`);
            driveFolder    = { success: true, folderUrl: existingEntry.driveUrl, folderName: existingEntry.driveFolderName, existing: true };
            registryItemId = existingEntry.itemId;
            if (timelineRange) {
                try {
                    await writeRegistryEntry({
                        itemId: existingEntry.itemId,
                        eventName: elementName,
                        flexEventFolderUUID: elementId,
                        driveUrl: existingEntry.driveUrl,
                        mondayClientId: mondayClientId || null,
                        mondayVenueId: mondayVenueId || null,
                        timelineRange,
                    });
                } catch (regErr) {
                    console.warn(`[create-folder] Registry timeline update skipped: ${regErr.message}`);
                }
            }
            return;
        }

        // Not in registry (or no Drive link yet) - create the Drive folder
        try {
            driveFolder = await createProjectFolder(projectName.trim(), elementId, clientName || '', pmEmail || '');
        } catch (driveErr) {
            console.warn(`[create-folder] Drive folder skipped: ${driveErr.message}`);
        }

        // Write to registry (create or update) - non-fatal
        try {
            registryItemId = await writeRegistryEntry({
                itemId:              existingEntry?.itemId || null, // update if partial entry existed
                eventName:           elementName,
                flexEventFolderUUID: elementId,
                driveUrl:            driveFolder?.folderUrl || null,
                mondayClientId:      mondayClientId || null,
                mondayVenueId:       mondayVenueId  || null,
                timelineRange,
            });
            if (registryItemId && !existingEntry) {
                const check = await removeIfDuplicateRegistryRow(elementId, registryItemId);
                if (check.removed) {
                    registryItemId = check.winnerId;
                    // The older row wins; make sure it carries the Drive link
                    if (driveFolder?.folderUrl) {
                        await writeRegistryEntry({
                            itemId: check.winnerId,
                            eventName: elementName,
                            flexEventFolderUUID: elementId,
                            driveUrl: driveFolder.folderUrl,
                            mondayClientId: mondayClientId || null,
                            mondayVenueId: mondayVenueId || null,
                            timelineRange,
                        });
                    }
                }
            }
        } catch (regErr) {
            console.warn(`[create-folder] Registry write skipped: ${regErr.message}`);
        }
    });

    // Propagate event dates + Drive link to any existing quote-based projects.
    // Projects are ONLY created by the quote sync handler (POST with quoteNumber).
    // create-folder does NOT create stub projects. If one or more projects already
    // exist for this event folder UUID (quotes were synced first, or this is a
    // re-run), push the dates and Drive link onto ALL of them.
    //
    // Multiple quotes can share the same event folder (two separate projects at the
    // same event) - so we update ALL matches, not just the first.
    try {
        const dateColumnValues = {
            text_mm466djv: elementId,   // Flex Event Folder UUID
            ...(prepDate   && { date_mm4at0qc: { date: prepDate.trim()   } }),
            ...(returnDate && { date_mm4a7fn6: { date: returnDate.trim() } }),
            ...(driveFolder?.folderUrl && { link_mm5fa4b8: { url: driveFolder.folderUrl, text: 'Google Drive Folder' } }),
            ...(driveFolder?.contractsFolderUrl && { link_mm5tav3c: { url: driveFolder.contractsFolderUrl, text: 'Contracts Drive Folder' } }),
            ...(mondayClientId && { board_relation_mm3x8evw: { item_ids: [parseInt(mondayClientId, 10)] } }),
            ...(clientName     && { text_mm435rt8:          clientName.trim() }),
            ...(mondayVenueId  && { board_relation_mm3xrm02: { item_ids: [parseInt(mondayVenueId, 10)] } }),
        };

        // Find ALL projects that already share this event folder UUID
        const existingProjects = await (async () => {
            const q = `query {
                items_page_by_column_values(
                    limit: 10,
                    board_id: ${PROJECTS_BOARD_ID},
                    columns: [{ column_id: "text_mm466djv", column_values: ["${elementId}"] }]
                ) { items { id name } }
            }`;
            const data = await mondayRequest(q);
            return data?.items_page_by_column_values?.items || [];
        })();

        if (existingProjects.length > 0) {
            // Update ALL matching projects - each quote is its own project but they share this event folder
            await Promise.all(existingProjects.map(async (proj) => {
                const mut = `mutation {
                    change_multiple_column_values(
                        board_id:      ${PROJECTS_BOARD_ID},
                        item_id:       ${proj.id},
                        column_values: ${JSON.stringify(JSON.stringify(dateColumnValues))}
                    ) { id }
                }`;
                await mondayRequest(mut);
                console.log(`[create-folder] Updated dates on project "${proj.name}" (${proj.id})`);
            }));
            console.log(`[create-folder] Propagated dates/Drive link to ${existingProjects.length} project(s) for event folder ${elementId}`);
        } else {
            console.log(`[create-folder] No existing projects for event folder ${elementId} - dates will be applied when quotes sync`);
        }
    } catch (mondayErr) {
        console.warn(`[create-folder] monday date propagation skipped: ${mondayErr.message}`);
    }

    return res.status(200).json({
        ok:                true,
        flexEventFolderId: elementId,
        flexElementNumber: elementNumber,
        flexElementName:   elementName,
        prepDate:          prepDate?.trim()   || null,
        returnDate:        returnDate?.trim()  || null,
        timelineRange:     timelineRange || null,
        clientLinked:      !!mondayClientId,
        clientFlexId:      clientUUID || null,
        clientMondayId:    mondayClientId || null,
        venueLinked:       !!mondayVenueId,
        venueFlexId:       venueUUID || null,
        venueMondayId:     mondayVenueId || null,
        driveFolder:       driveFolder || null,
        registryItemId:    registryItemId || null,
    });
}

// ======================================================================
// HELPER: Resolve client name -> Flex contact UUID
// Uses GET /api/contact/search (PageContactSearchEntry response)
// ======================================================================
async function resolveClientUUIDByName(clientName) {
    try {
        const encoded = encodeURIComponent(clientName);
        const res = await fetch(`${FLEX_BASE_URL}/api/contact/search?searchText=${encoded}&size=5`, {
            headers: { 'X-Auth-Token': FLEX_API_KEY, 'Accept': 'application/json' }
        });
        if (!res.ok) return null;
        const data    = await res.json();
        const results = data?.content || [];
        if (!results.length) return null;
        const exact = results.find(c => c.name?.trim().toLowerCase() === clientName.toLowerCase());
        const match = exact || results[0];
        console.log(`[create-folder] Client resolved: "${match.name}" -> ${match.id}`);
        return match.id || null;
    } catch (err) {
        console.warn(`[create-folder] Client lookup failed: ${err.message}`);
        return null;
    }
}

// ======================================================================
// ACTION HANDLER: ?action=backfill-folder
// For existing Flex event folders that never got a Drive folder.
// Skips Flex element creation - Drive folder + Registry + Projects only.
// ======================================================================
async function handleBackfillFolder(req, res) {
    const { flexEventFolderUUID, projectName, prepDate, returnDate, clientName, venueName, pmEmail } = req.body || {};

    if (!flexEventFolderUUID?.trim()) return res.status(400).json({ ok: false, error: 'flexEventFolderUUID is required' });
    if (!projectName?.trim())         return res.status(400).json({ ok: false, error: 'projectName is required' });

    const folderUuid = flexEventFolderUUID.trim();
    console.log(`\nbackfill-folder | "${projectName}" | uuid: ${folderUuid}`);

    // Resolve monday contact IDs for client + venue in parallel
    const [mondayClientId, mondayVenueId] = await Promise.all([
        clientName?.trim() ? findContactByFlexUuid(null, clientName.trim()) : Promise.resolve(null),
        venueName?.trim()  ? findContactByFlexUuid(null, venueName.trim())  : Promise.resolve(null),
    ]);
    if (mondayClientId) console.log(`[backfill-folder] Client: ${clientName} -> ${mondayClientId}`);
    if (mondayVenueId)  console.log(`[backfill-folder] Venue: ${venueName} -> ${mondayVenueId}`);

    let driveFolder    = null;
    let registryItemId = null;

    const outcome = await withLock(`registry:${folderUuid}`, async () => {
        // Check registry - reuse Drive link if already exists
        const existingEntry = await findRegistryEntry(folderUuid);

        if (existingEntry?.lookupFailed) {
            return { fatal: `Registry lookup failed, nothing was created: ${existingEntry.error}` };
        }

        if (existingEntry?.driveUrl) {
            console.log(`[backfill-folder] Drive folder already in registry - reusing: ${existingEntry.driveUrl}`);
            driveFolder    = { success: true, folderUrl: existingEntry.driveUrl, folderName: existingEntry.driveFolderName, existing: true };
            registryItemId = existingEntry.itemId;
            return { ok: true };
        }

        // Create Drive folder from template
        try {
            driveFolder = await createProjectFolder(projectName.trim(), folderUuid, clientName || '', pmEmail || '');
            console.log(`[backfill-folder] Drive folder created: ${driveFolder?.folderUrl}`);
        } catch (driveErr) {
            console.error(`[backfill-folder] Drive folder creation failed: ${driveErr.message}`);
            return { fatal: `Drive folder creation failed: ${driveErr.message}` };
        }

        // Write/update registry entry
        try {
            registryItemId = await writeRegistryEntry({
                itemId:              existingEntry?.itemId || null,
                eventName:           projectName.trim(),
                flexEventFolderUUID: folderUuid,
                driveUrl:            driveFolder?.folderUrl || null,
                mondayClientId:      mondayClientId || null,
                mondayVenueId:       mondayVenueId  || null,
                timelineRange:       buildOrderedTimelineRange(prepDate, returnDate),
            });
            if (registryItemId && !existingEntry) {
                const check = await removeIfDuplicateRegistryRow(folderUuid, registryItemId);
                if (check.removed) {
                    registryItemId = check.winnerId;
                    if (driveFolder?.folderUrl) {
                        await writeRegistryEntry({
                            itemId: check.winnerId,
                            eventName: projectName.trim(),
                            flexEventFolderUUID: folderUuid,
                            driveUrl: driveFolder.folderUrl,
                            mondayClientId: mondayClientId || null,
                            mondayVenueId: mondayVenueId || null,
                        });
                    }
                }
            }
            console.log(`[backfill-folder] Registry updated: ${registryItemId}`);
        } catch (regErr) {
            console.warn(`[backfill-folder] Registry write failed (non-fatal): ${regErr.message}`);
        }
        return { ok: true };
    });

    if (outcome?.fatal) {
        return res.status(500).json({ ok: false, error: outcome.fatal });
    }

    // Propagate Drive link + dates to all matching Projects board items
    const updatedProjects = [];
    try {
        const colValues = {
            text_mm466djv: folderUuid,
            ...(driveFolder?.folderUrl && { link_mm5fa4b8: { url: driveFolder.folderUrl, text: 'Google Drive Folder' } }),
            ...(driveFolder?.contractsFolderUrl && { link_mm5tav3c: { url: driveFolder.contractsFolderUrl, text: 'Contracts Drive Folder' } }),
            ...(prepDate   && { date_mm4at0qc: { date: prepDate.trim()   } }),
            ...(returnDate && { date_mm4a7fn6: { date: returnDate.trim() } }),
            ...(mondayClientId && { board_relation_mm3x8evw: { item_ids: [parseInt(mondayClientId, 10)] } }),
            ...(clientName     && { text_mm435rt8: clientName.trim() }),
            ...(mondayVenueId  && { board_relation_mm3xrm02: { item_ids: [parseInt(mondayVenueId, 10)] } }),
            ...(venueName      && { text_mm43r22q:  venueName.trim()  }),
        };

        const searchQ = `query {
            items_page_by_column_values(
                limit: 10,
                board_id: ${PROJECTS_BOARD_ID},
                columns: [{ column_id: "text_mm466djv", column_values: ["${folderUuid}"] }]
            ) { items { id name } }
        }`;
        const searchData = await mondayRequest(searchQ);
        const projects   = searchData?.items_page_by_column_values?.items || [];

        await Promise.all(projects.map(async proj => {
            const mut = `mutation {
                change_multiple_column_values(
                    board_id:      ${PROJECTS_BOARD_ID},
                    item_id:       ${proj.id},
                    column_values: ${JSON.stringify(JSON.stringify(colValues))}
                ) { id }
            }`;
            await mondayRequest(mut);
            updatedProjects.push({ id: proj.id, name: proj.name });
            console.log(`[backfill-folder] Updated project "${proj.name}" (${proj.id})`);
        }));

        if (projects.length === 0) {
            console.log(`[backfill-folder] No Projects board items found for UUID ${folderUuid}`);
        }
    } catch (propErr) {
        console.warn(`[backfill-folder] Project propagation failed (non-fatal): ${propErr.message}`);
    }

    return res.status(200).json({
        ok:                true,
        flexEventFolderUUID: folderUuid,
        projectName:       projectName.trim(),
        driveFolder:       driveFolder || null,
        registryItemId:    registryItemId || null,
        updatedProjects,
    });
}
// ======================================================================
// ACTION HANDLER: ?action=backfill-event-timelines
// Backfills Event Timeline (timerange_mm9qzdjh) on Event Folder Registry
// (18423176877) from Flex Event Folder plannedStartDate -> plannedEndDate.
// NEVER touches PROJECTS_BOARD_ID (18415679761).
// ======================================================================
async function handleBackfillEventTimelines(req, res) {
    if (!EVENT_TIMELINE_BACKFILL_SECRET) {
        return res.status(500).json({ ok: false, error: 'EVENT_TIMELINE_BACKFILL_SECRET is not configured' });
    }

    const providedSecret = getProvidedSecret(req);
    if (!providedSecret || providedSecret !== EVENT_TIMELINE_BACKFILL_SECRET) {
        return res.status(401).json({ ok: false, error: 'Unauthorized: invalid or missing backfill secret' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const dryRun = body.dryRun !== false; // Default to dry-run for safety
    const limitRaw = body.limit ?? req.query?.limit ?? 10;
    const afterIdRaw = body.afterId ?? req.query?.afterId ?? null;
    const planToken = body.planToken || null;

    const limit = Math.min(Math.max(parseInt(limitRaw, 10) || 10, 1), 54);
    const afterId = afterIdRaw ? String(afterIdRaw).trim() : null;

    let verifiedPlan = null;
    if (!dryRun) {
        const check = await verifyBackfillPlan(planToken);
        if (!check.valid) {
            return res.status(400).json({
                ok: false,
                error: `Dry-run plan required before writing: ${check.reason}`,
            });
        }
        verifiedPlan = check.plan;
    }

    // 1. Fetch items from Event Folder Registry board (18423176877) only
    const allItems = [];
    let cursor = null;
    do {
        const cursorArg = cursor ? `, cursor: "${cursor}"` : '';
        const query = `query {
            boards(ids: [${EVENT_FOLDER_REGISTRY_ID}]) {
                items_page(limit: 100${cursorArg}) {
                    cursor
                    items {
                        id
                        name
                        column_values(ids: ["${REG_COL_UUID}", "${REG_COL_TIMELINE}"]) {
                            id
                            text
                            value
                        }
                    }
                }
            }
        }`;

        const mData = await mondayRequest(query);
        const page = mData?.boards?.[0]?.items_page;
        cursor = page?.cursor || null;
        for (const item of (page?.items || [])) {
            allItems.push(item);
        }
    } while (cursor);

    // Sort numerically by item ID for deterministic afterId cursor stepping
    allItems.sort((a, b) => Number(a.id) - Number(b.id));

    let candidateItems = allItems;
    if (afterId) {
        const afterNum = Number(afterId);
        candidateItems = allItems.filter(item =>
            Number.isFinite(afterNum) && Number.isFinite(Number(item.id))
                ? Number(item.id) > afterNum
                : String(item.id) > afterId
        );
    }

    const batch = candidateItems.slice(0, limit);
    const nextAfterId = candidateItems.length > limit && batch.length > 0
        ? String(batch[batch.length - 1].id)
        : null;

    const itemsReport = [];
    const plannedWrites = [];

    for (const item of batch) {
        const uuidCol = item.column_values?.find(c => c.id === REG_COL_UUID);
        const timelineCol = item.column_values?.find(c => c.id === REG_COL_TIMELINE);

        const flexUuid = uuidCol?.text?.trim() || null;
        let existingRange = null;
        if (timelineCol?.value) {
            try {
                const parsedVal = JSON.parse(timelineCol.value);
                if (parsedVal?.from || parsedVal?.to) existingRange = parsedVal;
            } catch {
                if (timelineCol?.text?.trim()) existingRange = { text: timelineCol.text.trim() };
            }
        }

        if (existingRange) {
            itemsReport.push({
                itemId: item.id,
                name: item.name,
                flexUuid,
                status: 'SKIPPED_ALREADY_POPULATED',
                existingTimeline: existingRange,
            });
            continue;
        }

        if (!flexUuid) {
            itemsReport.push({
                itemId: item.id,
                name: item.name,
                flexUuid: null,
                status: 'SKIPPED_MISSING_UUID',
            });
            continue;
        }

        try {
            const hdUrl = `${FLEX_BASE_URL}/api/element/${encodeURIComponent(flexUuid)}/header-data?codeList=plannedStartDate,plannedEndDate`;
            const hdRes = await fetchFlexWithRetry(hdUrl);
            const hd = await hdRes.json();

            const startDate = extractIsoDate(hd?.plannedStartDate);
            const endDate = extractIsoDate(hd?.plannedEndDate);

            if (!startDate || !endDate) {
                itemsReport.push({
                    itemId: item.id,
                    name: item.name,
                    flexUuid,
                    status: 'SKIPPED_MISSING_DATES',
                    plannedStartDate: startDate,
                    plannedEndDate: endDate,
                });
                continue;
            }

            const ordered = buildOrderedTimelineRange(startDate, endDate);
            const from = ordered.from;
            const to = ordered.to;

            itemsReport.push({
                itemId: item.id,
                name: item.name,
                flexUuid,
                status: dryRun ? 'WOULD_WRITE' : 'READY_TO_WRITE',
                timeline: { from, to },
            });

            plannedWrites.push({
                itemId: item.id,
                name: item.name,
                flexUuid,
                from,
                to,
            });
        } catch (err) {
            itemsReport.push({
                itemId: item.id,
                name: item.name,
                flexUuid,
                status: 'ERROR_FLEX_FETCH',
                error: err.message,
            });
        }
    }

    if (dryRun) {
        const issuedAt = Date.now();
        const expiresAt = issuedAt + BACKFILL_PLAN_TTL_MS;
        const planDigest = plannedWrites.map(w => `${w.itemId}:${w.from}:${w.to}`).sort();
        const planTokenOut = await signBackfillPlan({
            boardId: EVENT_FOLDER_REGISTRY_ID,
            columnId: REG_COL_TIMELINE,
            afterId,
            limit,
            writes: planDigest,
            iat: issuedAt,
            exp: expiresAt,
        });

        return res.status(200).json({
            ok: true,
            dryRun: true,
            boardId: EVENT_FOLDER_REGISTRY_ID,
            columnId: REG_COL_TIMELINE,
            totalRegistryItems: allItems.length,
            batchCount: batch.length,
            nextAfterId,
            wouldWriteCount: plannedWrites.length,
            planExpiresAt: new Date(expiresAt).toISOString(),
            planToken: planTokenOut,
            items: itemsReport,
        });
    }

    // Apply writes ONLY to Event Folder Registry (18423176877) and ONLY to REG_COL_TIMELINE
    const expectedDigest = plannedWrites.map(w => `${w.itemId}:${w.from}:${w.to}`).sort();
    const tokenDigest = verifiedPlan?.writes || [];
    if (
        verifiedPlan?.boardId !== EVENT_FOLDER_REGISTRY_ID ||
        verifiedPlan?.columnId !== REG_COL_TIMELINE ||
        JSON.stringify(expectedDigest) !== JSON.stringify(tokenDigest)
    ) {
        return res.status(409).json({
            ok: false,
            error: 'Plan mismatch: board state or batch parameters changed since dry-run plan was signed. Re-run dryRun first.',
        });
    }

    const writeResults = [];
    for (const w of plannedWrites) {
        const colPayload = {
            [REG_COL_TIMELINE]: { from: w.from, to: w.to },
        };
        const mutation = `mutation {
            change_multiple_column_values(
                board_id: ${EVENT_FOLDER_REGISTRY_ID},
                item_id: ${w.itemId},
                column_values: ${JSON.stringify(JSON.stringify(colPayload))}
            ) { id }
        }`;

        try {
            await mondayRequest(mutation);
            writeResults.push({
                itemId: w.itemId,
                name: w.name,
                timeline: { from: w.from, to: w.to },
                status: 'WRITTEN',
            });
        } catch (e) {
            writeResults.push({
                itemId: w.itemId,
                name: w.name,
                status: 'WRITE_FAILED',
                error: e.message,
            });
        }
    }

    return res.status(200).json({
        ok: true,
        dryRun: false,
        boardId: EVENT_FOLDER_REGISTRY_ID,
        columnId: REG_COL_TIMELINE,
        writtenCount: writeResults.filter(r => r.status === 'WRITTEN').length,
        nextAfterId,
        results: writeResults,
        skippedOrErrored: itemsReport.filter(r => r.status !== 'READY_TO_WRITE'),
    });
}

// ======================================================================
// ACTION HANDLER: ?action=sync-folder-names
// Makes the Event Folder Registry row name AND the Google Drive folder name
// match the CURRENT Flex event folder name, matched by Flex Event Folder UUID.
//
// Writes only:
//   - the item NAME on the registry board (18423176877)
//   - the NAME of the Drive folder linked on that row (never moves or deletes it)
// NEVER touches PROJECTS_BOARD_ID (18415679761).
//
// Drive folders are only renamed when they sit directly inside the projects
// Drive folder, are not in the trash, and no other folder there already has the
// target name. Anything else is reported as DRIVE_SKIPPED with the reason.
//
// Same safety pattern as backfill-event-timelines:
//   - requires EVENT_TIMELINE_BACKFILL_SECRET
//   - defaults to dryRun; apply needs the signed planToken from a dry run
//
// POST /api/create-project-from-quote?action=sync-folder-names
// Body: { dryRun?: true, limit?: 10 (max 60), afterId?, planToken?, syncDrive?: true }
//   syncDrive: false renames registry rows only (the old behavior)
// ======================================================================
async function handleSyncFolderNames(req, res) {
    if (!EVENT_TIMELINE_BACKFILL_SECRET) {
        return res.status(500).json({ ok: false, error: 'EVENT_TIMELINE_BACKFILL_SECRET is not configured' });
    }
    const providedSecret = getProvidedSecret(req);
    if (!providedSecret || providedSecret !== EVENT_TIMELINE_BACKFILL_SECRET) {
        return res.status(401).json({ ok: false, error: 'Unauthorized: invalid or missing backfill secret' });
    }

    const body      = req.body && typeof req.body === 'object' ? req.body : {};
    const dryRun    = body.dryRun !== false; // default to dry-run for safety
    const limit     = Math.min(Math.max(parseInt(body.limit ?? req.query?.limit ?? 10, 10) || 10, 1), 60);
    const afterId   = (body.afterId ?? req.query?.afterId) ? String(body.afterId ?? req.query?.afterId).trim() : null;
    const planToken = body.planToken || null;
    const syncDrive = body.syncDrive !== false && !!GOOGLE_SERVICE_ACCOUNT_KEY;
    const NAME_PLAN_COLUMN = syncDrive ? 'name+drive' : 'name';

    let verifiedPlan = null;
    if (!dryRun) {
        const check = await verifyBackfillPlan(planToken);
        if (!check.valid) {
            return res.status(400).json({ ok: false, error: 'Dry-run plan required before writing: ' + check.reason });
        }
        verifiedPlan = check.plan;
    }

    // 1. All registry rows (id, name, UUID, Drive link)
    const allItems = [];
    let cursor = null;
    do {
        const cursorArg = cursor ? ', cursor: "' + cursor + '"' : '';
        const query = 'query { boards(ids: [' + EVENT_FOLDER_REGISTRY_ID + ']) { items_page(limit: 100' + cursorArg + ') { cursor items { id name column_values(ids: ["' + REG_COL_UUID + '", "' + REG_COL_DRIVE + '"]) { id text value } } } } }';
        const mData = await mondayRequest(query);
        const page = mData?.boards?.[0]?.items_page;
        cursor = page?.cursor || null;
        for (const item of (page?.items || [])) allItems.push(item);
    } while (cursor);

    allItems.sort((a, b) => Number(a.id) - Number(b.id));
    let candidates = allItems;
    if (afterId) {
        const afterNum = Number(afterId);
        candidates = allItems.filter(i => Number(i.id) > afterNum);
    }
    const batch       = candidates.slice(0, limit);
    const nextAfterId = candidates.length > limit && batch.length > 0 ? String(batch[batch.length - 1].id) : null;

    // 2. Compare each row to the current Flex folder name (5 Flex calls at a time)
    const itemsReport   = [];
    const plannedWrites = [];
    const inspected     = [];

    const inspect = async (item) => {
        const flexUuid = item.column_values?.find(c => c.id === REG_COL_UUID)?.text?.trim() || null;
        const driveCol = item.column_values?.find(c => c.id === REG_COL_DRIVE);
        let driveUrl = null;
        if (driveCol?.value) {
            try { driveUrl = JSON.parse(driveCol.value)?.url || driveCol.text || null; } catch { driveUrl = driveCol.text || null; }
        } else if (driveCol?.text) {
            driveUrl = driveCol.text;
        }
        const base = { itemId: item.id, flexUuid, currentName: item.name };
        if (!flexUuid) return { report: { ...base, status: 'SKIPPED_MISSING_UUID' } };
        try {
            const hdUrl = FLEX_BASE_URL + '/api/element/' + encodeURIComponent(flexUuid) + '/header-data?codeList=name';
            const hdRes = await fetchFlexWithRetry(hdUrl);
            const hd    = await hdRes.json();
            const flexName = normName(deepExtractName(hd?.name));
            if (!flexName) return { report: { ...base, status: 'SKIPPED_EMPTY_FLEX_NAME' } };
            const nameChanged = flexName !== normName(item.name);
            const report = nameChanged
                ? { ...base, status: dryRun ? 'WOULD_RENAME' : 'READY_TO_RENAME', newName: flexName }
                : { ...base, status: 'UNCHANGED' };
            return {
                report,
                flexName,
                driveUrl,
                write: nameChanged ? { itemId: item.id, flexUuid, oldName: item.name, newName: flexName } : null,
            };
        } catch (err) {
            return { report: { ...base, status: 'ERROR_FLEX_FETCH', error: err.message } };
        }
    };

    const CONCURRENCY = 5;
    for (let i = 0; i < batch.length; i += CONCURRENCY) {
        const wave = await Promise.all(batch.slice(i, i + CONCURRENCY).map(inspect));
        for (const r of wave) {
            itemsReport.push(r.report);
            inspected.push(r);
            if (r.write) plannedWrites.push(r.write);
        }
    }

    // 2b. Plan the Drive folder renames (one Drive listing, then pure bookkeeping in row order)
    const drivePlans = [];
    let driveError = null;
    if (syncDrive) {
        const withLinks = inspected.filter(r => r.flexName && r.driveUrl);
        if (withLinks.length > 0) {
            try {
                const token   = await getCachedDriveToken();
                const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
                const index   = await listProjectsDriveFolders(headers);
                for (const r of withLinks) {
                    const plan = planDriveRename(index, r.driveUrl, r.flexName);
                    if (plan.action === 'rename') {
                        drivePlans.push({ itemId: r.report.itemId, flexUuid: r.report.flexUuid, ...plan });
                        itemsReport.push({ itemId: r.report.itemId, flexUuid: r.report.flexUuid, status: dryRun ? 'WOULD_RENAME_DRIVE' : 'READY_TO_RENAME_DRIVE', driveFolderId: plan.folderId, oldDriveName: plan.oldName, newDriveName: plan.newName });
                    } else if (plan.action === 'skip') {
                        itemsReport.push({ itemId: r.report.itemId, flexUuid: r.report.flexUuid, status: 'DRIVE_SKIPPED', driveFolderId: plan.folderId, reason: plan.reason });
                    }
                }
            } catch (e) {
                driveError = e.message;
                console.warn('[sync-folder-names] Drive planning failed: ' + e.message);
            }
        }
    }

    const planDigest = [
        ...plannedWrites.map(w => w.itemId + '=>' + w.newName),
        ...drivePlans.map(d => d.itemId + '#drive=>' + d.folderId + '=>' + d.newName),
    ].sort();

    // 3. Dry run: report + signed 30-minute plan
    if (dryRun) {
        const issuedAt  = Date.now();
        const expiresAt = issuedAt + BACKFILL_PLAN_TTL_MS;
        const planTokenOut = await signBackfillPlan({
            boardId:  EVENT_FOLDER_REGISTRY_ID,
            columnId: NAME_PLAN_COLUMN,
            afterId,
            limit,
            writes: planDigest,
            iat: issuedAt,
            exp: expiresAt,
        });
        return res.status(200).json({
            ok: true,
            dryRun: true,
            boardId: EVENT_FOLDER_REGISTRY_ID,
            syncDrive,
            driveError,
            totalRegistryItems: allItems.length,
            batchCount: batch.length,
            nextAfterId,
            wouldRenameCount: plannedWrites.length,
            wouldRenameDriveCount: drivePlans.length,
            planExpiresAt: new Date(expiresAt).toISOString(),
            planToken: planTokenOut,
            items: itemsReport,
        });
    }

    // 4. Apply: only if live state still matches the signed dry-run plan
    if (
        verifiedPlan?.boardId  !== EVENT_FOLDER_REGISTRY_ID ||
        verifiedPlan?.columnId !== NAME_PLAN_COLUMN ||
        (verifiedPlan?.afterId ?? null) !== afterId ||
        verifiedPlan?.limit    !== limit ||
        JSON.stringify(planDigest) !== JSON.stringify(verifiedPlan?.writes || [])
    ) {
        return res.status(409).json({
            ok: false,
            error: 'Plan mismatch: Flex names, registry names, Drive names, or batch parameters changed since the dry-run plan was signed. Re-run dryRun first.',
        });
    }

    const writeResults = [];
    for (const w of plannedWrites) {
        const colPayload = { name: w.newName };
        const mutation = 'mutation { change_multiple_column_values(board_id: ' + EVENT_FOLDER_REGISTRY_ID + ', item_id: ' + w.itemId + ', column_values: ' + JSON.stringify(JSON.stringify(colPayload)) + ') { id } }';
        try {
            await mondayRequest(mutation);
            console.log('[sync-folder-names] Renamed ' + w.itemId + ': "' + w.oldName + '" -> "' + w.newName + '"');
            writeResults.push({ itemId: w.itemId, oldName: w.oldName, newName: w.newName, status: 'RENAMED' });
        } catch (e) {
            writeResults.push({ itemId: w.itemId, oldName: w.oldName, newName: w.newName, status: 'WRITE_FAILED', error: e.message });
        }
    }

    const driveResults = [];
    if (drivePlans.length > 0) {
        try {
            const token   = await getCachedDriveToken();
            const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
            for (const d of drivePlans) {
                try {
                    await applyDriveRename(headers, d.folderId, d.newName);
                    console.log('[sync-folder-names] Renamed Drive folder ' + d.folderId + ': "' + d.oldName + '" -> "' + d.newName + '"');
                    driveResults.push({ itemId: d.itemId, driveFolderId: d.folderId, oldName: d.oldName, newName: d.newName, status: 'DRIVE_RENAMED' });
                } catch (e) {
                    driveResults.push({ itemId: d.itemId, driveFolderId: d.folderId, oldName: d.oldName, newName: d.newName, status: 'DRIVE_RENAME_FAILED', error: e.message });
                }
            }
        } catch (e) {
            for (const d of drivePlans) driveResults.push({ itemId: d.itemId, driveFolderId: d.folderId, status: 'DRIVE_RENAME_FAILED', error: e.message });
        }
    }

    return res.status(200).json({
        ok: true,
        dryRun: false,
        boardId: EVENT_FOLDER_REGISTRY_ID,
        syncDrive,
        renamedCount: writeResults.filter(r => r.status === 'RENAMED').length,
        driveRenamedCount: driveResults.filter(r => r.status === 'DRIVE_RENAMED').length,
        nextAfterId,
        results: writeResults,
        driveResults,
        skippedOrErrored: itemsReport.filter(r => !['READY_TO_RENAME', 'READY_TO_RENAME_DRIVE', 'UNCHANGED'].includes(r.status)),
    });
}
// ======================================================================
// ACTION HANDLER: ?action=sync-budget
// Fast, targeted budget sync for the Vibe app to call after a quote is created
// or repriced in Flex. No Flex search needed - uses UUIDs directly.
//
// POST /api/create-project-from-quote?action=sync-budget
// Body: { mondayItemId, quoteUUID }
//   mondayItemId - Projects board item ID to update
//   quoteUUID    - Flex financial document / quote UUID (text_mm4cwasc)
//
// Returns: { ok, itemId, budget }
// ======================================================================
async function handleSyncBudget(req, res) {
    try {
        const { mondayItemId, quoteUUID } = req.body || {};

        if (!mondayItemId) return res.status(400).json({ ok: false, error: 'mondayItemId is required' });
        if (!quoteUUID)    return res.status(400).json({ ok: false, error: 'quoteUUID is required' });

        console.log(`\nsync-budget | item: ${mondayItemId} | quote: ${quoteUUID}`);

        // Fetch only totalPrice from Flex header-data - fast, single field
        const hdRes = await fetch(
            `${FLEX_BASE_URL}/api/element/${quoteUUID}/header-data?codeList=totalPrice`,
            { headers: { 'X-Auth-Token': FLEX_API_KEY, 'Accept': 'application/json' } }
        );
        if (!hdRes.ok) throw new Error(`Flex header-data returned HTTP ${hdRes.status}`);
        const hd = await hdRes.json();

        const budget = extractFlexNumericValue(hd?.totalPrice);
        console.log(`[sync-budget] totalPrice from Flex: ${budget}`);

        // Write to Estimated Budget column on the Projects board
        const mutation = `mutation {
            change_column_value(
                board_id:  ${PROJECTS_BOARD_ID},
                item_id:   ${mondayItemId},
                column_id: "numeric_mm3xzncg",
                value:     ${JSON.stringify(String(budget))}
            ) { id }
        }`;
        await mondayRequest(mutation);

        console.log(`[sync-budget] Estimated Budget updated -> ${budget} on item ${mondayItemId}`);
        return res.status(200).json({ ok: true, itemId: mondayItemId, budget });

    } catch (err) {
        console.error('[sync-budget] Error:', err.message);
        return res.status(500).json({ ok: false, error: err.message });
    }
}

// ======================================================================
// ACTION HANDLER: ?action=audit-drive-folders
// Audits all Projects board items - checks whether a matching Google Drive
// folder exists for each project and optionally writes back the URL.
//
// GET /api/create-project-from-quote?action=audit-drive-folders
//   ?fix=true&dryRun=false  -> write found Drive URLs to the Google Drive Folder column
//   ?group=       -> scope to one board group
//   ?dryRun=true (default)  -> report only, no writes
//
// Returns: { ok, mode, summary, results[] }
// ======================================================================
async function handleAuditDriveFolders(req, res) {
    const fix         = req.query?.fix     === 'true';
    const dryRun      = req.query?.dryRun  !== 'false'; // safe default
    const groupFilter = req.query?.group   || null;
    const shouldWrite = fix && !dryRun;
    const DRIVE_URL_COL    = 'link_mm5fa4b8';  // "Google Drive Folder" link column on Projects board
    const AUDIT_PARENT_ID  = '0AAdFvqzEGrPzUk9PVA';
    const AUDIT_BASE       = 'https://www.googleapis.com/drive/v3';

    console.log(`\nDrive Folder Audit | fix=${fix} | dryRun=${dryRun} | group=${groupFilter || 'all'}`);

    try {
        if (!GOOGLE_SERVICE_ACCOUNT_KEY) {
            return res.status(500).json({ ok: false, error: 'GOOGLE_SERVICE_ACCOUNT_KEY not configured' });
        }
        const auditToken       = await getGoogleAccessToken();
        const auditAuthHeaders = { Authorization: `Bearer ${auditToken}`, 'Content-Type': 'application/json' };

        // Fetch all projects from monday
        const auditProjects = [];
        let auditCursor     = null;
        do {
            const cursorClause = auditCursor ? `, cursor: "${auditCursor}"` : '';
            const groupClause  = groupFilter  ? `(ids: ["${groupFilter}"])` : '';
            const auditQuery   = `query {
                boards(ids: [${PROJECTS_BOARD_ID}]) {
                    groups ${groupClause} {
                        id title
                        items_page(limit: 100${cursorClause}) {
                            cursor
                            items {
                                id name
                                column_values(ids: ["text_mm3x2yr6", "${DRIVE_URL_COL}"]) { id text }
                            }
                        }
                    }
                }
            }`;
            const auditData = await mondayRequest(auditQuery);
            const groups = auditData?.boards?.[0]?.groups || [];
            auditCursor  = null;
            for (const group of groups) {
                const page = group.items_page;
                auditCursor = page?.cursor || null;
                for (const item of (page?.items || [])) {
                    const flexCol  = item.column_values?.find(c => c.id === 'text_mm3x2yr6');
                    const driveCol = item.column_values?.find(c => c.id === DRIVE_URL_COL);
                    auditProjects.push({
                        id:             item.id,
                        name:           item.name,
                        flexProjectNum: flexCol?.text?.trim()  || null,
                        mondayDriveUrl: driveCol?.text?.trim() || null,
                        group:          group.title,
                    });
                }
            }
        } while (auditCursor);

        console.log(`[audit] Found ${auditProjects.length} projects to check`);

        // Search Drive for each project (5 at a time)
        const auditResults = [];
        const BATCH        = 5;
        for (let i = 0; i < auditProjects.length; i += BATCH) {
            const batch = auditProjects.slice(i, i + BATCH);
            const batchRes = await Promise.all(batch.map(async proj => {
                console.log(`  "${proj.name}"`);
                try {
                    const safeName = proj.name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
                    const q = encodeURIComponent(
                        `name = '${safeName}' and '${AUDIT_PARENT_ID}' in parents ` +
                        `and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
                    );
                    const driveRes = await fetch(
                        `${AUDIT_BASE}/files?q=${q}&fields=files(id,name,webViewLink,createdTime)` +
                        `&supportsAllDrives=true&includeItemsFromAllDrives=true`,
                        { headers: auditAuthHeaders }
                    );
                    const driveData   = await driveRes.json();
                    const folders     = driveData.files || [];
                    const driveStatus = folders.length === 0 ? 'NOT_FOUND'
                                      : folders.length === 1 ? 'FOUND'
                                      :                        'MULTIPLE_FOUND';
                    let action = driveStatus === 'NOT_FOUND'  ? 'NEEDS_FOLDER_CREATED'
                               : !proj.mondayDriveUrl && !fix ? 'FOUND_NOT_LINKED'
                               : !proj.mondayDriveUrl && fix  ? (shouldWrite ? 'WRITING_URL' : 'WOULD_WRITE_URL')
                               :                                 'ALREADY_LINKED';
                    if (shouldWrite && !proj.mondayDriveUrl && folders.length > 0) {
                        try {
                            const writeVal = JSON.stringify(JSON.stringify({ url: folders[0].webViewLink, text: 'Google Drive Folder' }));
                            const writeMut = `mutation { change_column_value(board_id: ${PROJECTS_BOARD_ID}, item_id: ${proj.id}, column_id: "${DRIVE_URL_COL}", value: ${writeVal}) { id } }`;
                            await mondayRequest(writeMut);
                            action = 'URL_WRITTEN';
                        } catch (we) { action = `WRITE_FAILED: ${we.message}`; }
                    }
                    return {
                        mondayId: proj.id, projectName: proj.name, group: proj.group,
                        flexProjectNum: proj.flexProjectNum, mondayDriveUrl: proj.mondayDriveUrl,
                        driveStatus, action,
                        driveFolders: folders.map(f => ({ id: f.id, name: f.name, url: f.webViewLink, createdTime: f.createdTime })),
                        primaryDriveUrl: folders[0]?.webViewLink || null,
                    };
                } catch (err) {
                    return { mondayId: proj.id, projectName: proj.name, group: proj.group, driveStatus: 'ERROR', action: 'ERROR', error: err.message };
                }
            }));
            auditResults.push(...batchRes);
        }

        const summary = {
            total:             auditResults.length,
            found:             auditResults.filter(r => r.driveStatus === 'FOUND').length,
            notFound:          auditResults.filter(r => r.driveStatus === 'NOT_FOUND').length,
            multipleFound:     auditResults.filter(r => r.driveStatus === 'MULTIPLE_FOUND').length,
            alreadyLinked:     auditResults.filter(r => r.action === 'ALREADY_LINKED').length,
            foundNotLinked:    auditResults.filter(r => ['FOUND_NOT_LINKED', 'WOULD_WRITE_URL'].includes(r.action)).length,
            urlsWritten:       auditResults.filter(r => r.action === 'URL_WRITTEN').length,
            needsFolderCreate: auditResults.filter(r => r.action === 'NEEDS_FOLDER_CREATED').length,
            errors:            auditResults.filter(r => r.driveStatus === 'ERROR').length,
        };
        console.log('[audit] Summary:', JSON.stringify(summary));

        return res.status(200).json({
            ok: true,
            mode: shouldWrite ? 'WRITE' : 'DRY_RUN',
            summary,
            results: auditResults.sort((a, b) => {
                const ord = { NOT_FOUND: 0, MULTIPLE_FOUND: 1, FOUND: 2, ERROR: 3 };
                return (ord[a.driveStatus] ?? 9) - (ord[b.driveStatus] ?? 9);
            }),
        });
    } catch (err) {
        console.error('[audit] Error:', err.message);
        return res.status(500).json({ ok: false, error: err.message });
    }
}

// ======================================================================
// MAIN HANDLER
// ======================================================================
export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Backfill-Secret');

    if (req.method === 'OPTIONS') return res.status(200).end();
    // audit-drive-folders is GET; all other actions are POST
    if (req.query?.action !== 'audit-drive-folders' && req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    // Route: ?action=create-folder
    if (req.query?.action === 'create-folder') {
        try {
            return await handleCreateFolder(req, res);
        } catch (err) {
            console.error('[create-folder] Error:', err.message);
            return res.status(500).json({ ok: false, error: err.message });
        }
    }

    // Route: ?action=backfill-folder
    // For existing Flex event folders that never got a Drive folder created.
    // Skips Flex element creation entirely - Drive folder + Registry + Project
    // propagation only.
    //
    // POST /api/create-project-from-quote?action=backfill-folder
    // Body: {
    //   flexEventFolderUUID,  // required - existing Flex event folder UUID
    //   projectName,           // required - used for Drive folder name
    //   prepDate?,             // YYYY-MM-DD
    //   returnDate?,           // YYYY-MM-DD
    //   clientName?,
    //   venueName?,
    //   pmEmail?
    // }
    if (req.query?.action === 'backfill-folder') {
        try {
            return await handleBackfillFolder(req, res);
        } catch (err) {
            console.error('[backfill-folder] Error:', err.message);
            return res.status(500).json({ ok: false, error: err.message });
        }
    }

    // Route: ?action=backfill-event-timelines
    if (req.query?.action === 'backfill-event-timelines') {
        try {
            return await handleBackfillEventTimelines(req, res);
        } catch (err) {
            console.error('[backfill-timelines] Error:', err.message);
            return res.status(500).json({ ok: false, error: err.message });
        }
    }

    // Route: ?action=sync-folder-names
    if (req.query?.action === 'sync-folder-names') {
        try {
            return await handleSyncFolderNames(req, res);
        } catch (err) {
            console.error('[sync-folder-names] Error:', err.message);
            return res.status(500).json({ ok: false, error: err.message });
        }
    }

    // Route: ?action=sync-budget
    if (req.query?.action === 'sync-budget') {
        return handleSyncBudget(req, res);
    }

    // Route: ?action=audit-drive-folders
    if (req.query?.action === 'audit-drive-folders') {
        return handleAuditDriveFolders(req, res);
    }

    // Default route: quote sync
    try {
        return await handleQuoteSync(req, res);
    } catch (error) {
        console.error('Sync Pipeline Dropout:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
}
// ======================================================================
// DEFAULT ROUTE: quote sync (POST with quoteNumber / elementId / itemId)
// One quote = one project. Registry row is renamed / seeded from the Flex
// EVENT FOLDER name. Never creates anything when a lookup failed.
// ======================================================================
async function handleQuoteSync(req, res) {
    const quoteId = req.body?.quoteNumber || req.body?.elementId || req.body?.itemId || req.body?.['Flex Quote Number'];
    if (!quoteId) return res.status(400).json({ error: 'Missing active quote target tracking identifier parameter' });

    // ===== STEP 1: Search Flex for the quote =====
    console.log(`Initializing document index locator lookup for quote: ${quoteId}`);
    const searchUrl = `${FLEX_BASE_URL}/api/search?searchText=${encodeURIComponent(quoteId)}&searchTypes=all&includeClosed=true`;
    const searchResponse = await fetch(searchUrl, {
        headers: { 'X-Auth-Token': FLEX_API_KEY, 'Accept': 'application/json' }
    });
    if (!searchResponse.ok) throw new Error(`Flex Global Search lookup rejected request with status: ${searchResponse.status}`);

    const searchData = await searchResponse.json();
    console.log('Raw Flex search response:', JSON.stringify(searchData, null, 2));

    const results = searchData.data || searchData.content || searchData.elements || searchData;
    if (!results || results.length === 0) throw new Error(`Quote identity reference "${quoteId}" not found in system.`);

    // ===== STEP 1.5: CLASSIFY ALL SEARCH RESULTS -> EXTRACT THE THREE UUIDs =====
    let quoteUUID         = null;
    let eventFolderUUID   = null;
    let equipmentListUUID = null;

    const resultArray = Array.isArray(results) ? results : [results];

    for (const result of resultArray) {
        const domain = (result.domainId || result.domain || result.type || '').toLowerCase();
        const id     = result.id || result.elementId || result.uuid;
        const name   = result.name || result.displayName || '(no name)';
        console.log(`  domain="${domain}" | id=${id} | name="${name}"`);

        if (['equipment-list', 'pull-sheet', 'pullsheet'].includes(domain)) {
            equipmentListUUID = id;
            console.log(`  -> Equipment List UUID: ${id}`);

        } else if (['project', 'event-folder', 'event_folder', 'folder', 'simple-project-element'].includes(domain)) {
            eventFolderUUID = id;
            console.log(`  -> Event Folder UUID: ${id}`);

        } else if (['quote', 'financial-document', 'financial_document', 'financialdocument'].includes(domain)) {
            quoteUUID = id;
            console.log(`  -> Quote UUID: ${id}`);

        } else {
            console.log(`  -> Unrecognized domain "${domain}" - holding as fallback`);
            if (!quoteUUID) {
                quoteUUID = id;
                console.log(`  -> Quote UUID (fallback - first unrecognized result): ${id}`);
            }
        }
    }

    const internalId = quoteUUID || resultArray[0].id || resultArray[0].elementId;
    console.log(`\nInternal ID for header-data fetch: ${internalId}`);

    // ===== STEP 1.6: FALLBACK - Event Folder + Equipment List via Name Search =====
    if (!eventFolderUUID || !equipmentListUUID) {
        try {
            const rawQuoteName  = resultArray[0]?.name || '';
            const dashIndex     = rawQuoteName.lastIndexOf(' - ');
            const strippedName  = dashIndex !== -1 ? rawQuoteName.substring(0, dashIndex).trim() : '';
            const searchTerms   = [];
            if (strippedName) searchTerms.push(strippedName);
            if (rawQuoteName && rawQuoteName !== strippedName) searchTerms.push(rawQuoteName);

            console.log(`\nSTEP 1.6 - Searching for event folder by name. Terms to try: ${JSON.stringify(searchTerms)}`);

            for (const term of searchTerms) {
                if (eventFolderUUID && equipmentListUUID) break;

                console.log(`  Name search: "${term}"`);
                const nameSearchUrl = `${FLEX_BASE_URL}/api/search?searchText=${encodeURIComponent(term)}&searchTypes=all&includeClosed=true`;
                const nameSearchRes = await fetch(nameSearchUrl, {
                    headers: { 'X-Auth-Token': FLEX_API_KEY, 'Accept': 'application/json' }
                });
                console.log(`  Name search status: ${nameSearchRes.status}`);

                if (!nameSearchRes.ok) {
                    console.warn(`  Name search returned ${nameSearchRes.status} - skipping term`);
                    continue;
                }

                const nameSearchData = await nameSearchRes.json();
                console.log(`Name search results for "${term}":`, JSON.stringify(nameSearchData, null, 2));

                const nameResults = Array.isArray(nameSearchData)
                    ? nameSearchData
                    : (nameSearchData.data || nameSearchData.content || nameSearchData.elements || []);

                for (const r of nameResults) {
                    const domain = (r.domainId || r.domain || r.searchType || r.type || '').toLowerCase();
                    const id     = r.id || r.elementId || r.uuid;
                    const rName  = r.name || r.displayName || '(no name)';
                    console.log(`    domain="${domain}" | id=${id} | name="${rName}"`);

                    if (!equipmentListUUID && ['equipment-list', 'pull-sheet', 'pullsheet'].includes(domain)) {
                        equipmentListUUID = id;
                        console.log(`    -> Equipment List UUID (from name search): ${id}`);

                    } else if (!eventFolderUUID && ['project', 'event-folder', 'event_folder', 'folder', 'element', 'simple-project-element'].includes(domain)) {
                        eventFolderUUID = id;
                        console.log(`    -> Event Folder UUID (from name search): ${id}`);
                    }
                }
            }

            if (!eventFolderUUID)   console.warn('Event Folder UUID still not found after name search');
            if (!equipmentListUUID) console.warn('Equipment List UUID still not found after name search');

        } catch (e) {
            console.warn('Step 1.6 name search failed:', e.message);
        }
    }

    // ===== STEP 1.7: LAST RESORT - Equipment List UUID via direct endpoint scan =====
    if (!equipmentListUUID) {
        const scanId = eventFolderUUID || internalId;
        const label  = eventFolderUUID ? 'event folder' : 'quote (fallback - no folder UUID yet)';
        console.log(`Scanning equipment lists under ${label}: ${scanId}`);

        const urlsToTry = [
            `${FLEX_BASE_URL}/api/equipment-list?elementId=${scanId}&page=0&size=10`,
            `${FLEX_BASE_URL}/api/equipment-list?parentElementId=${scanId}&page=0&size=10`,
            `${FLEX_BASE_URL}/api/pull-sheet?elementId=${scanId}&page=0&size=10`,
            `${FLEX_BASE_URL}/api/pull-sheet?parentElementId=${scanId}&page=0&size=10`,
            `${FLEX_BASE_URL}/api/element/${scanId}/equipment-list`,
            `${FLEX_BASE_URL}/api/element/${scanId}/pull-sheet`,
        ];

        for (const url of urlsToTry) {
            try {
                const eqRes = await fetch(url, {
                    headers: { 'X-Auth-Token': FLEX_API_KEY, 'Accept': 'application/json' }
                });
                console.log(`  [${eqRes.status}] ${url}`);
                if (eqRes.ok) {
                    const eqData  = await eqRes.json();
                    console.log('Equipment list response:', JSON.stringify(eqData, null, 2));
                    const eqItems = Array.isArray(eqData) ? eqData : (eqData.content || eqData.data || []);
                    if (eqItems.length > 0) {
                        equipmentListUUID = eqItems[0].id;
                        console.log(`Equipment List UUID: ${equipmentListUUID}`);
                        break;
                    } else {
                        console.warn('  Returned 200 but zero items in result');
                    }
                }
            } catch (e) {
                console.warn(`  Fetch error on ${url}: ${e.message}`);
            }
        }

        if (!equipmentListUUID) {
            console.warn('All equipment list endpoint attempts exhausted - UUID not found this run');
        }
    }

    // Log what we have so far
    console.log('\nUUID SUMMARY (pre-header-data):');
    console.log(`  Event Folder : ${eventFolderUUID   || 'NOT FOUND'}`);
    console.log(`  Quote        : ${quoteUUID         || 'NOT FOUND'}`);
    console.log(`  Equip List   : ${equipmentListUUID || 'NOT FOUND'}`);

    // ===== STEP 2: Fetch Flex quote header data =====
    const dataUrl = `${FLEX_BASE_URL}/api/element/${internalId}/header-data?codeList=elementNumber,name,clientId,venueId,personResponsibleId,personResponsibleDefaultEmailAddress,eventDate,plannedStartDate,plannedEndDate,totalPrice,notes,equipmentList`;
    const dataResponse = await fetch(dataUrl, {
        headers: { 'X-Auth-Token': FLEX_API_KEY, 'Accept': 'application/json' }
    });
    if (!dataResponse.ok) throw new Error(`Flex header data mapping path failed: ${dataResponse.status}`);

    const data = await dataResponse.json();
    console.log('Flex header data:', JSON.stringify(data, null, 2));

    if (!eventFolderUUID) {
        eventFolderUUID = data.parentElementId || data?.data?.parentElementId || null;
        if (eventFolderUUID) console.log(`Event Folder UUID from header data: ${eventFolderUUID}`);
    }

    // ===== STEP 3: Precision isolate the real wrapped 36-character UUID strings =====
    const clientUuid = extractContactUuid(data?.clientId);
    const venueUuid  = extractContactUuid(data?.venueId);

    // ===== STEP 4: Resolve true corporate titles =====
    const clientFallback = deepExtractName(data?.clientId) || '';
    const venueFallback  = deepExtractName(data?.venueId)  || '';

    // Resolve both identity lookups in parallel - they're independent Flex API calls
    const [clientResolvedName, venueResolvedName] = await Promise.all([
        fetchContactNameFromFlex(clientUuid, clientFallback),
        fetchContactNameFromFlex(venueUuid,  venueFallback)
    ]);

    const quoteNumber    = deepExtractName(data?.elementNumber) || String(quoteId);
    const projectName    = deepExtractName(data?.name)          || 'Untitled Project';
    const totalEstimate  = extractFlexNumericValue(data?.totalPrice);
    const notesText      = deepExtractName(data?.notes)         || 'No Notes';

    console.log(`RESOLVED IDENTITY -> Client: "${clientResolvedName}" | Venue: "${venueResolvedName}"`);

    // ===== STEP 5: Resolve monday contacts, and read the Flex EVENT FOLDER's name + dates =====
    // The registry row is named after the Flex event folder, not the quote.
    const folderInfoPromise = (async () => {
        if (!eventFolderUUID) return { name: null, timelineRange: null };
        try {
            const folderUrl = `${FLEX_BASE_URL}/api/element/${encodeURIComponent(eventFolderUUID)}/header-data?codeList=name,plannedStartDate,plannedEndDate`;
            const folderRes = await fetchFlexWithRetry(folderUrl, { maxRetries: 1 });
            const folderHd  = await folderRes.json();
            return {
                name: normName(deepExtractName(folderHd?.name)) || null,
                timelineRange: buildOrderedTimelineRange(folderHd?.plannedStartDate, folderHd?.plannedEndDate),
            };
        } catch (folderErr) {
            console.warn(`[sync] Event folder name/date lookup skipped: ${folderErr.message}`);
            return { name: null, timelineRange: null };
        }
    })();

    const [matchedClientId, matchedVenueId, folderInfo] = await Promise.all([
        findContactByFlexUuid(clientUuid, clientResolvedName),
        findContactByFlexUuid(venueUuid,  venueResolvedName),
        folderInfoPromise,
    ]);

    // ===== STEP 5.5: Make sure the registry row exists and carries the current folder name =====
    // Awaited (not fire-and-forget), serialized per folder UUID, and never creates a
    // row when the registry lookup failed. A failure here never blocks the project sync.
    let registryResult = null;
    if (eventFolderUUID) {
        try {
            const timelineRange = folderInfo.timelineRange
                || buildOrderedTimelineRange(data?.plannedStartDate, data?.plannedEndDate);
            registryResult = await ensureRegistryEntry({
                flexEventFolderUUID: eventFolderUUID,
                eventName:           folderInfo.name || projectName,
                mondayClientId:      matchedClientId || null,
                mondayVenueId:       matchedVenueId  || null,
                timelineRange,
                // Only rename an existing row when we really read the folder's name from Flex
                renameExisting:      !!folderInfo.name,
            });
            console.log(`[sync] Registry: ${JSON.stringify(registryResult)}`);
        } catch (regErr) {
            console.warn(`[sync] Registry step failed (non-fatal): ${regErr.message}`);
        }
    }

    // ===== STEP 6: Build the unified row mapping data frame object =====
    const columnValues = {
        text_mm3x2yr6:             quoteNumber,
        numeric_mm3xzncg:          totalEstimate,
        long_text_mm3xfve1:        notesText,
        date_mm3z1vqz:             { date: new Date().toISOString().split('T')[0] },
        color_mm3y3bxj:            { label: 'Synced' },

        // THE THREE FLEX UUIDs
        ...(eventFolderUUID   && { text_mm466djv: eventFolderUUID }),
        ...(quoteUUID         && { text_mm4cwasc: quoteUUID }),
        ...(equipmentListUUID && { text_mm3y7xwa: equipmentListUUID }),
    };

    if (matchedClientId) columnValues.board_relation_mm3x8evw = { item_ids: [parseInt(matchedClientId, 10)] };
    if (matchedVenueId)  columnValues.board_relation_mm3xrm02 = { item_ids: [parseInt(matchedVenueId,  10)] };

    if (data?.eventDate) {
        const dateStr   = deepExtractName(data.eventDate);
        const dateMatch = dateStr ? dateStr.match(/(\d{4}-\d{2}-\d{2})/) : null;
        if (dateMatch) columnValues.date_mm3xca9r = { date: dateMatch[1] };
    }

    // Prep Date (plannedStartDate from Flex)
    if (data?.plannedStartDate) {
        const dateStr   = deepExtractName(data.plannedStartDate);
        const dateMatch = dateStr ? dateStr.match(/(\d{4}-\d{2}-\d{2})/) : null;
        if (dateMatch) columnValues.date_mm4at0qc = { date: dateMatch[1] };
    }

    // Return Date (plannedEndDate from Flex)
    if (data?.plannedEndDate) {
        const dateStr   = deepExtractName(data.plannedEndDate);
        const dateMatch = dateStr ? dateStr.match(/(\d{4}-\d{2}-\d{2})/) : null;
        if (dateMatch) columnValues.date_mm4a7fn6 = { date: dateMatch[1] };
    }

    console.log('\nColumn values to write:', JSON.stringify(columnValues, null, 2));

    console.log('\nFINAL UUID WRITE STATUS:');
    console.log(`  Event Folder -> text_mm466djv : ${eventFolderUUID   || 'NOT WRITTEN'}`);
    console.log(`  Quote        -> text_mm4cwasc : ${quoteUUID         || 'NOT WRITTEN'}`);
    console.log(`  Equip List   -> text_mm3y7xwa : ${equipmentListUUID || 'NOT WRITTEN'}`);

    // ===== STEP 7: Update existing OR create new project =====
    // Drive folder creation is intentionally NOT done here.
    // ?action=create-folder owns Drive folder creation - it runs once during
    // the Vibe app project setup flow before any quote is associated.
    // This handler is a data sync tool only.
    //
    // The check-then-create runs one at a time per quote number, and:
    //   - if the project lookup FAILED, nothing is created (503, safe to retry)
    //   - after a create, if an older project with the same quote number exists,
    //     the new one is deleted and the older one is updated instead
    const updateProject = async (projectId) => {
        const updateMutation = `mutation {
            change_multiple_column_values(
                item_id: ${projectId},
                board_id: ${PROJECTS_BOARD_ID},
                column_values: ${JSON.stringify(JSON.stringify(columnValues))}
            ) {
                id
                name
            }
        }`;
        const updateData = await mondayRequest(updateMutation);
        return updateData.change_multiple_column_values.id;
    };

    const syncOutcome = await withLock(`project:${quoteNumber}`, async () => {
        const existing = await findExistingProjectByFlexNumber(quoteNumber);

        if (existing.lookupFailed) {
            return { lookupFailed: true, error: existing.error };
        }

        if (existing.itemId) {
            console.log(`Updating existing project ID: ${existing.itemId}`);
            const id = await updateProject(existing.itemId);
            console.log(`SUCCESS: Project updated - ID: ${id}`);
            return { resultItemId: id, operationType: 'UPDATED', duplicateProjectIds: existing.ids.slice(1) };
        }

        console.log(`Creating new project: "${projectName}"`);
        const createMutation = `mutation { create_item(board_id: ${PROJECTS_BOARD_ID}, item_name: ${JSON.stringify(projectName)}, column_values: ${JSON.stringify(JSON.stringify(columnValues))}) { id } }`;
        const createData = await mondayRequest(createMutation);
        const newId = String(createData.create_item.id);
        console.log(`SUCCESS: New project created - ID: ${newId}`);

        const check = await removeIfDuplicateProject(quoteNumber, newId);
        if (check.removed) {
            // An older project already existed (an overlapping run created it first).
            const id = await updateProject(check.winnerId);
            return { resultItemId: id, operationType: 'UPDATED', dedupedFrom: newId };
        }
        return { resultItemId: newId, operationType: 'CREATED' };
    });

    if (syncOutcome.lookupFailed) {
        console.error(`Project lookup failed - nothing was created: ${syncOutcome.error}`);
        return res.status(503).json({
            success: false,
            error: 'Could not check the Projects board for an existing project, so nothing was created. Safe to retry.',
            detail: syncOutcome.error,
        });
    }

    const { resultItemId, operationType } = syncOutcome;

    // Project Event Folder link (same Vercel invocation)
    await linkVerifiedEventFolder({
        projectId: resultItemId, quoteId: quoteUUID,
        flexBase: FLEX_BASE_URL, flexKey: FLEX_API_KEY, mondayKey: MONDAY_API_KEY,
        mode: process.env.PROJECT_EVENT_FOLDER_LINK_MODE,
        folderDefinitionId: process.env.FLEX_EVENT_DEFINITION_ID,
    });

    return res.status(200).json({
        success: true,
        projectId: resultItemId,
        operation: operationType,
        flexNumber: quoteNumber,
        registry: registryResult,
        ...(syncOutcome.dedupedFrom ? { dedupedFrom: syncOutcome.dedupedFrom } : {}),
        ...(syncOutcome.duplicateProjectIds?.length ? { duplicateProjectIds: syncOutcome.duplicateProjectIds } : {}),
        uuids: {
            eventFolder:   { column: 'text_mm466djv', value: eventFolderUUID   || null },
            quote:         { column: 'text_mm4cwasc',  value: quoteUUID         || null },
            equipmentList: { column: 'text_mm3y7xwa',  value: equipmentListUUID || null }
        }
    });
}

async function linkVerifiedEventFolder({
  projectId,
  quoteId,
  flexBase,
  flexKey,
  mondayKey,
  mode,
  folderDefinitionId,
  fetcher = globalThis.fetch,
  log = console,
}) {
  if (mode !== 'dry-run' && mode !== 'write') return 'off';

  const PROJECTS = '18415679761';
  const REGISTRY = '18423176877';
  const QUOTE_COL = 'text_mm4cwasc';
  const FOLDER_COL = 'text_mm5f4g7g';
  const REL_COL = 'board_relation_mm9rpww1';

  // Keep the original rollout exceptions untouched until reviewed.
  const EXCLUDED = new Set([
    '13704784753', '13550671745', '12711500657', '12744746087',
    '12744758550', '12802765534', '13048656771', '12648154791',
    '12659212473', '13309663525', '13425521349', '13561276457',
  ]);

  const id = String(projectId ?? '');
  const uuid = value =>
    typeof value === 'string' &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.trim())
      ? value.trim().toLowerCase()
      : null;
  const quote = uuid(quoteId);
  const val = (item, col) => item?.column_values?.find(v => v.id === col);

  const stop = (status, registryItemId) => {
    log.info('[project-event-folder]', {
      projectId: id,
      status,
      ...(registryItemId ? { registryItemId } : {}),
    });
    return status;
  };

  if (!/^\d+$/.test(id) || !quote) return stop('invalid_project_or_quote');
  if (EXCLUDED.has(id)) return stop('excluded_from_rollout');

  try {
    if (!flexKey || !mondayKey || typeof flexBase !== 'string') {
      return stop('configuration_missing');
    }

    const url = new URL(flexBase.includes('://') ? flexBase : 'https://' + flexBase);
    if (
      url.origin !== 'https://anticstudios.flexrentalsolutions.com' ||
      url.username || url.password || url.search || url.hash ||
      !/^\/(?:f5\/?)?$/.test(url.pathname)
    ) return stop('invalid_flex_base');

    // Give the optional link step one short timeout across all its requests.
    const signal = AbortSignal.timeout(4500);
    const readJson = async (endpoint, init) => {
      const res = await fetcher(endpoint, { ...init, signal, redirect: 'error' });
      if (!res.ok) throw new Error('http_' + res.status);
      return res.json();
    };
    const flex = path => readJson(url.origin + '/f5/api/v1/' + path, {
      headers: { 'X-Auth-Token': flexKey, Accept: 'application/json' },
    });
    const monday = async (query, variables) => {
      const result = await readJson('https://api.monday.com/v2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: mondayKey },
        body: JSON.stringify({ query, variables }),
      });
      if (result?.errors?.length || !result?.data) throw new Error('monday_graphql_error');
      return result.data;
    };

    const getProject = async () => {
      const data = await monday(`query ProjectEventFolderState($id: ID!, $cols: [String!]) {
        items(ids: [$id]) {
          id state board { id } parent_item { id }
          column_values(ids: $cols) {
            id text
            ... on BoardRelationValue { linked_item_ids }
          }
        }
      }`, { id, cols: [QUOTE_COL, REL_COL] });

      const item = data?.items?.[0];
      if (
        String(item?.id) !== id || String(item?.board?.id) !== PROJECTS ||
        item?.state !== 'active' || item.parent_item ||
        uuid(val(item, QUOTE_COL)?.text) !== quote
      ) return null;

      const links = val(item, REL_COL)?.linked_item_ids;
      return Array.isArray(links) ? links.map(String) : null;
    };

    const baseline = await getProject();
    if (baseline === null) return stop('project_not_verified');
    if (baseline.length) return stop('existing_link_preserved');

    const [element, ancestors, definitions] = await Promise.all([
      flex('elements/' + quote),
      flex('elements/' + quote + '/ancestors'),
      flex('element-definitions'),
    ]);

    const normalize = value => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!Array.isArray(definitions)) return stop('invalid_flex_definitions');

    const folders = definitions.filter(d =>
      folderDefinitionId ? d?.id === folderDefinitionId : normalize(d?.name) === 'event folder'
    );
    const quotes = definitions.filter(d => normalize(d?.name) === 'quote');
    if (
      folders.length !== 1 || !folders[0]?.id ||
      !quotes.some(d => d?.id && d.id === element?.definition?.id) ||
      uuid(element?.id) !== quote
    ) return stop('invalid_flex_definition_or_quote');

    if (!Array.isArray(ancestors)) return stop('invalid_flex_ancestry');
    const chain = [element, ...ancestors];
    const chainIds = chain.map(entry => uuid(entry?.id));
    if (
      chainIds.some(value => !value) ||
      new Set(chainIds).size !== chain.length ||
      chain.some((entry, i) =>
        !entry?.definition?.id ||
        (i + 1 < chain.length
          ? uuid(entry.parent?.id) !== chainIds[i + 1]
          : entry.parent != null)
      )
    ) return stop('inconsistent_flex_ancestry');

    const folder = ancestors.find(entry => entry.definition.id === folders[0].id);
    if (!folder) return stop('no_event_folder_ancestor');
    const folderUUID = uuid(folder.id);

    // Check all registry pages for duplicate UUIDs before allowing a write.
    const selections = 'cursor items { id state parent_item { id } column_values(ids: $cols) { id text } }';
    const cols = [FOLDER_COL];
    const head = await monday(`query EventFolderRegistryHead($board: ID!, $cols: [String!]) {
      boards(ids: [$board]) {
        id columns(ids: $cols) { id type }
        items_page(limit: 250) { ${selections} }
      }
    }`, { board: REGISTRY, cols });

    const registry = head?.boards?.[0];
    if (
      String(registry?.id) !== REGISTRY ||
      !registry.columns?.some(c => c.id === FOLDER_COL && c.type === 'text')
    ) return stop('registry_not_verified');

    const seen = new Set();
    const matches = new Set();
    let page = registry.items_page;

    for (let pages = 0; ; pages++) {
      if (!Array.isArray(page?.items)) return stop('registry_not_verified');

      for (const row of page.items) {
        if (
          row.state === 'active' && !row.parent_item &&
          uuid(val(row, FOLDER_COL)?.text) === folderUUID
        ) matches.add(String(row.id));
      }

      if (matches.size > 1) return stop('duplicate_registry_uuid');
      if (!page.cursor) break;
      if (pages >= 3 || seen.has(page.cursor)) return stop('registry_scan_incomplete');
      seen.add(page.cursor);

      const next = await monday(`query EventFolderRegistryNext($cursor: String!, $cols: [String!]) {
        next_items_page(cursor: $cursor, limit: 250) { ${selections} }
      }`, { cursor: page.cursor, cols });
      page = next?.next_items_page;
    }

    const [target] = matches;
    if (!target || !/^\d+$/.test(target) || !Number.isSafeInteger(Number(target))) {
      return stop('no_unique_registry_row');
    }
    if (mode === 'dry-run') return stop('would_link', target);

    // Recheck just before writing to minimize the chance of replacing a manual edit.
    const latest = await getProject();
    if (latest === null) return stop('project_not_verified');
    if (latest.length) return stop('existing_link_preserved');

    const changed = await monday(`mutation SetProjectEventFolder(
      $board: ID!, $item: ID!, $col: String!, $value: JSON!
    ) {
      change_column_value(board_id: $board, item_id: $item, column_id: $col, value: $value) { id }
    }`, {
      board: PROJECTS,
      item: id,
      col: REL_COL,
      value: JSON.stringify({ item_ids: [Number(target)] }),
    });

    if (String(changed?.change_column_value?.id) !== id) {
      return stop('write_not_confirmed', target);
    }
    return stop('linked', target);
  } catch (err) {
    // Never fail the existing quote sync or log credentials or response bodies.
    const code = err?.message;
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return stop('lookup_timed_out');
    }
    if (/^http_\d{3}$/.test(code ?? '') || code === 'monday_graphql_error') {
      return stop(code);
    }
    return stop('link_step_failed');
  }
}
