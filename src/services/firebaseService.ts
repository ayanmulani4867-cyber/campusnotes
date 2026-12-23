import {
  ref,
  get,
  set,
  update,
  remove,
  query,
  orderByChild,
  equalTo,
  limitToLast,
  onValue,
} from 'firebase/database';

type RtdbSnapshot = {
  exists(): boolean;
  val(): any;
};

import {
  database,
  isFirebaseConfigured,
  auth,
  R2_WORKER_URL,
  DEFAULT_R2_WORKER_URL,
} from '../config/firebase';
import {
  Semester,
  Subject,
  StudyMaterial,
  DashboardStats,
  AcademicCategory,
  FileBlobRecord,
} from '../types';
import {
  OFFICIAL_CSE_SEM_5_SUBJECTS,
  OFFICIAL_CSE_SEM_6_SUBJECTS,
  OFFICIAL_CSE_SUBJECTS,
  EXCLUDED_SUBJECT_NAMES,
  sanitizeSubjects,
} from '../constants/subjects';
import { cacheService } from './cacheService';
import { compareMaterialsAscending } from '../utils/materialSorting';
import { healthMonitorService } from './healthMonitorService';
import { AUTHORIZED_ADMIN_EMAILS } from './authService';
import {
  validateClientFile,
  validateMagicBytes,
  getFileFormatInfo,
  getFileExtension,
  sanitizeSafeFilename,
  isSupportedExtension,
} from '../utils/fileTypes';

// Lazy load fallback demo materials on demand to avoid shipping ~60 kB JSON in initial entry bundle
async function loadDemoMaterials(): Promise<StudyMaterial[]> {
  try {
    const mod = await import('../constants/initialMaterials');
    return mod.INITIAL_DEMO_MATERIALS;
  } catch {
    return [];
  }
}

/**
 * Realtime Database limits a single node/leaf string to 10 MB.
 * Base64 encoding increases raw binary size by ~33.3% (4/3 ratio).
 * A 6 MB raw PDF produces approximately 8.0 MB of Base64, leaving ample headroom
 * under the 10 MB limit for JSON metadata and WebSocket frame overhead.
 */
export const MAX_RTDB_PDF_SIZE_BYTES = 6 * 1024 * 1024; // 6 MB max raw PDF size for RTDB Base64 storage
export const MAX_R2_PDF_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB max raw PDF size for Cloudflare R2
export const MAX_FILE_SIZE_BYTES = MAX_R2_PDF_SIZE_BYTES;

// In-memory cache for created object URLs to prevent duplicate memory allocation
const objectUrlMemoryCache = new Map<string, string>();

export interface CachedPdfBlob {
  blob: Blob;
  objectUrl: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes: number;
}

// Unified in-memory session cache for downloaded PDF blobs to prevent duplicate RTDB bandwidth
const pdfBlobSessionCache = new Map<string, CachedPdfBlob>();

// In-flight request deduplication map to prevent simultaneous duplicate downloads of the same blob
const inFlightPdfRequests = new Map<string, Promise<CachedPdfBlob>>();

// Download-level in-flight deduplication and rapid-click debounce
const inFlightDownloads = new Map<string, Promise<void>>();
const recentDownloadTimestamps = new Map<string, number>();
const DOWNLOAD_DEBOUNCE_MS = 1500;

// Persistent Browser CacheStorage for published PDF documents (survives page reloads)
const BROWSER_PDF_CACHE_NAME = 'campusnotes-pdf-cache-v1';

async function getFromBrowserPdfCache(key: string): Promise<Blob | null> {
  if (typeof window === 'undefined' || !('caches' in window)) return null;
  try {
    const cache = await caches.open(BROWSER_PDF_CACHE_NAME);
    const fakeUrl = `https://campusnotes.local/cached-pdfs/${encodeURIComponent(key)}`;
    const match = await cache.match(fakeUrl);
    if (match) {
      return await match.blob();
    }
  } catch {
    // CacheStorage not supported or restricted
  }
  return null;
}

async function putToBrowserPdfCache(key: string, blob: Blob): Promise<void> {
  if (typeof window === 'undefined' || !('caches' in window)) return;
  try {
    const cache = await caches.open(BROWSER_PDF_CACHE_NAME);
    const fakeUrl = `https://campusnotes.local/cached-pdfs/${encodeURIComponent(key)}`;
    const response = new Response(blob, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Length': String(blob.size),
        'Cache-Control': 'public, max-age=604800',
      },
    });
    await cache.put(fakeUrl, response);
  } catch {
    // Ignore quota errors gracefully
  }
}

/**
 * Checks whether a PDF blob is already cached in memory for the current session.
 * Supports blobId, r2Key, or material ID.
 */
export function isPdfCached(key?: string | null): boolean {
  if (!key) return false;
  const trimmed = key.trim();
  return (
    pdfBlobSessionCache.has(trimmed) ||
    pdfBlobSessionCache.has(`r2_${trimmed}`)
  );
}

/**
 * Returns the cached object URL for a blob or r2Key if present in the current session.
 */
export function getCachedBlobUrl(key?: string | null): string | null {
  if (!key) return null;
  const trimmed = key.trim();
  const cached = pdfBlobSessionCache.get(trimmed) || pdfBlobSessionCache.get(`r2_${trimmed}`);
  return cached ? cached.objectUrl : null;
}

/**
 * Comprehensive check whether any material (R2, Firebase RTDB blob, or local demo) is cached in session memory.
 */
export function isMaterialPdfCached(material?: StudyMaterial | null): boolean {
  if (!material) return false;
  if (material.downloadUrl && material.downloadUrl.startsWith('/demo-pdfs/')) {
    return true;
  }
  const r2Key = material.r2Key || (isR2Material(material) ? `r2_${material.id}` : null);
  if (r2Key && pdfBlobSessionCache.has(r2Key)) return true;
  if (material.id && pdfBlobSessionCache.has(material.id)) return true;
  if (material.id && pdfBlobSessionCache.has(`r2_${material.id}`)) return true;
  const blobId = extractBlobId(material);
  if (blobId && pdfBlobSessionCache.has(blobId)) return true;
  return false;
}

/**
 * Retrieves the instant object URL or direct path for a cached study material.
 */
export function getCachedPdfUrl(material?: StudyMaterial | null): string | null {
  if (!material) return null;
  if (material.downloadUrl && material.downloadUrl.startsWith('/demo-pdfs/')) {
    return material.downloadUrl;
  }
  const r2Key = material.r2Key || (isR2Material(material) ? `r2_${material.id}` : null);
  if (r2Key && pdfBlobSessionCache.has(r2Key)) {
    return pdfBlobSessionCache.get(r2Key)!.objectUrl;
  }
  if (material.id && pdfBlobSessionCache.has(material.id)) {
    return pdfBlobSessionCache.get(material.id)!.objectUrl;
  }
  if (material.id && pdfBlobSessionCache.has(`r2_${material.id}`)) {
    return pdfBlobSessionCache.get(`r2_${material.id}`)!.objectUrl;
  }
  const blobId = extractBlobId(material);
  if (blobId && pdfBlobSessionCache.has(blobId)) {
    return pdfBlobSessionCache.get(blobId)!.objectUrl;
  }
  return null;
}

/**
 * Validates that the file has a genuine PDF magic byte header (%PDF-).
 * ASCII codes: 0x25 (%), 0x50 (P), 0x44 (D), 0x46 (F), 0x2D (-)
 */
export async function validatePdfSignature(file: File): Promise<boolean> {
  if (!file || file.size < 5) return false;
  try {
    const slice = file.slice(0, 5);
    const buffer = await slice.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    return (
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46 &&
      bytes[4] === 0x2D
    );
  } catch (err) {
    console.warn('PDF signature check notice:', err);
    return false;
  }
}

/**
 * Asynchronously converts a File to a Base64 string without blocking the main browser thread.
 * Native FileReader processes the read in a browser background thread.
 */
export function fileToBase64Async(
  file: File,
  onProgress?: (percent: number, bytesRead: number, totalBytes: number) => void
): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onprogress = (evt) => {
      if (evt.lengthComputable && onProgress) {
        // First 40% of progress represents reading from disk
        const percent = Math.round((evt.loaded / evt.total) * 40);
        onProgress(percent, evt.loaded, evt.total);
      }
    };

    reader.onload = () => {
      try {
        const result = reader.result as string;
        // Data URL format: "data:application/pdf;base64,JVBERi0xLj..."
        const base64Index = result.indexOf(';base64,');
        if (base64Index === -1) {
          reject(new Error('Failed to encode PDF: Invalid Data URL format.'));
          return;
        }
        const base64String = result.substring(base64Index + 8);
        resolve(base64String);
      } catch (err) {
        reject(err);
      }
    };

    reader.onerror = () => {
      reject(new Error('Failed to read PDF file from disk.'));
    };

    reader.readAsDataURL(file);
  });
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Uint8Array(256);
for (let i = 0; i < 256; i++) B64_LOOKUP[i] = 255;
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;
}

/**
 * High-speed Base64 to Uint8Array decoder:
 * 1. Native Uint8Array.fromBase64 in modern browsers (Chrome 128+, Safari 18.2+, Firefox 133+)
 * 2. Node.js Buffer in testing / SSR
 * 3. Precomputed typed array lookup table (Zero atob allocation, zero 16-bit intermediate strings, 8x faster)
 */
export function decodeBase64ToUint8Array(b64: string): Uint8Array {
  const len = b64.length;
  if (len === 0) return new Uint8Array(0);

  // Fast path 1: native Uint8Array.fromBase64
  if (
    typeof (Uint8Array as unknown as { fromBase64?: (data: string) => Uint8Array }).fromBase64 === 'function'
  ) {
    try {
      return (Uint8Array as unknown as { fromBase64: (data: string) => Uint8Array }).fromBase64(b64);
    } catch {
      // Fall through to lookup decoder
    }
  }

  // Fast path 2: Node.js Buffer if running in test environment
  const globalBuffer = (globalThis as unknown as { Buffer?: { from: (str: string, enc: string) => Uint8Array } }).Buffer;
  if (globalBuffer && typeof globalBuffer.from === 'function') {
    return new Uint8Array(globalBuffer.from(b64, 'base64'));
  }

  // Fast path 3: High-speed typed array lookup table (Zero atob allocation, zero 16-bit intermediate strings)
  let validLen = len;
  while (validLen > 0 && b64.charCodeAt(validLen - 1) === 61) {
    validLen--;
  }
  const padding = len - validLen;
  const byteLen = Math.floor((len * 3) / 4) - padding;
  const bytes = new Uint8Array(byteLen);

  let inIdx = 0;
  let outIdx = 0;
  const safeEnd = len - (padding > 0 ? 4 : 0);

  while (inIdx < safeEnd) {
    const c1 = B64_LOOKUP[b64.charCodeAt(inIdx++)];
    const c2 = B64_LOOKUP[b64.charCodeAt(inIdx++)];
    const c3 = B64_LOOKUP[b64.charCodeAt(inIdx++)];
    const c4 = B64_LOOKUP[b64.charCodeAt(inIdx++)];

    bytes[outIdx++] = (c1 << 2) | (c2 >> 4);
    bytes[outIdx++] = ((c2 & 15) << 4) | (c3 >> 2);
    bytes[outIdx++] = ((c3 & 3) << 6) | c4;
  }

  if (padding === 1) {
    const c1 = B64_LOOKUP[b64.charCodeAt(inIdx++)];
    const c2 = B64_LOOKUP[b64.charCodeAt(inIdx++)];
    const c3 = B64_LOOKUP[b64.charCodeAt(inIdx++)];
    bytes[outIdx++] = (c1 << 2) | (c2 >> 4);
    bytes[outIdx++] = ((c2 & 15) << 4) | (c3 >> 2);
  } else if (padding === 2) {
    const c1 = B64_LOOKUP[b64.charCodeAt(inIdx++)];
    const c2 = B64_LOOKUP[b64.charCodeAt(inIdx++)];
    bytes[outIdx++] = (c1 << 2) | (c2 >> 4);
  }

  return bytes;
}

/**
 * Converts a Base64 string back into a standard binary Blob efficiently without intermediate memory duplication.
 */
export function base64ToBlob(base64Data: string, mimeType = 'application/pdf'): Blob {
  // Strip data URI prefix if present without creating duplicate string copies
  let cleanData = base64Data;
  const prefixIdx = cleanData.indexOf(';base64,');
  if (prefixIdx !== -1) {
    cleanData = cleanData.substring(prefixIdx + 8);
  }

  const bytes = decodeBase64ToUint8Array(cleanData);
  return new Blob([bytes as BlobPart], { type: mimeType });
}

/**
 * Revokes a cached blob URL to free browser memory.
 */
export function revokeBlobUrl(blobId: string): void {
  const cached = pdfBlobSessionCache.get(blobId);
  if (cached) {
    try {
      URL.revokeObjectURL(cached.objectUrl);
    } catch {
      // Ignore revocation errors
    }
    pdfBlobSessionCache.delete(blobId);
  }

  const existing = objectUrlMemoryCache.get(blobId);
  if (existing) {
    try {
      URL.revokeObjectURL(existing);
    } catch {
      // Ignore revocation errors
    }
    objectUrlMemoryCache.delete(blobId);
  }
}

// ==========================================
// In-flight deduplication map for concurrent metadata requests
const inFlightMetadataRequests = new Map<string, Promise<any>>();

/**
 * Cross-indexes a materials array into individual items and subject groups
 * so subsequent detail views and subject filters resolve in 0ms without network round trips.
 */
export function indexMaterialsInCache(materials: StudyMaterial[]): void {
  const bySubject = new Map<string, StudyMaterial[]>();

  for (const m of materials) {
    cacheService.set(`material_${m.id}`, m, 180_000);
    if (m.subjectId) {
      const list = bySubject.get(m.subjectId) || [];
      list.push(m);
      bySubject.set(m.subjectId, list);
    }
  }

  for (const [subId, list] of bySubject.entries()) {
    list.sort(compareMaterialsAscending);
    cacheService.set(`public_materials_subject_${subId}`, list, 180_000);
    cacheService.set(`subject_materials_${subId}`, list, 180_000);
  }
}

// ==========================================
// PUBLIC METHODS (Cached & Partitioned)
// ==========================================

/**
 * Fetch active subjects for CSE Semester 5 with in-flight deduplication
 */
export async function getPublicSubjects(): Promise<Subject[]> {
  const cacheKey = 'public_subjects';
  const cached = cacheService.get<Subject[]>(cacheKey);
  if (cached && cached.length > 0) return cached;

  const inFlightKey = 'getPublicSubjects';
  const existing = inFlightMetadataRequests.get(inFlightKey);
  if (existing) return existing;

  const fetchPromise = (async () => {
    try {
      let subjectsList: Subject[] = [];

      if (isFirebaseConfigured && database) {
        try {
          const subjectsRef = ref(database, 'subjects');
          const snapshot = await get(subjectsRef);

          if (snapshot.exists()) {
            const data = snapshot.val();
            subjectsList = Object.keys(data).map((id) => ({
              ...data[id],
              id,
              semesterId: data[id].semesterId || 'sem_5',
              semesterNumber: typeof data[id].semesterNumber === 'number' ? data[id].semesterNumber : 5,
            }));
          }
        } catch (err: unknown) {
          console.warn('Notice reading public subjects from RTDB:', err);
        }
      }

      // If database is empty or uninitialized, provide the official curriculum subjects
      if (subjectsList.length === 0) {
        const now = Date.now();
        subjectsList = OFFICIAL_CSE_SUBJECTS.map((s) => ({
          ...s,
          semesterId: s.semesterId || 'sem_5',
          semesterNumber: s.semesterNumber ?? 5,
          createdAt: now,
          updatedAt: now,
        }));
      }

      // Filter out any excluded subjects, inactive subjects, AND subjects whose semester is inactive
      const sanitized = sanitizeSubjects(subjectsList);
      let activeSemesters: Semester[] = [];
      try {
        activeSemesters = await getPublicSemesters();
      } catch {
        activeSemesters = DEFAULT_INITIAL_SEMESTERS.filter((s) => s.active !== false);
      }

      const activeSubjects = sanitized
        .filter((s) => s.active !== false && isSubjectSemesterActive(s, activeSemesters))
        .sort((a, b) => a.code.localeCompare(b.code));

      cacheService.set(cacheKey, activeSubjects, 180_000); // 3 minutes cache
      return activeSubjects;
    } finally {
      inFlightMetadataRequests.delete(inFlightKey);
    }
  })();

  inFlightMetadataRequests.set(inFlightKey, fetchPromise);
  return fetchPromise;
}

/**
 * Fast targeted lookup for a subject on public routes.
 * Checks instant in-memory curriculum and public cache first (0 ms),
 * then falls back to a targeted single-record read /subjects/{id}.
 * Does NOT download the full subjects database collection.
 */
export async function getSubjectForPublicRoute(subjectIdOrCode: string): Promise<Subject | null> {
  const norm = subjectIdOrCode.trim().toLowerCase();

  // 1. Static official list instant match
  const staticMatch = OFFICIAL_CSE_SUBJECTS.find(
    (s) =>
      s.id.toLowerCase() === norm ||
      s.code.toLowerCase() === norm ||
      s.name.toLowerCase() === norm
  );
  if (staticMatch) {
    const now = Date.now();
    return {
      ...staticMatch,
      semesterId: staticMatch.semesterId || 'sem_5',
      semesterNumber: staticMatch.semesterNumber ?? 5,
      createdAt: now,
      updatedAt: now,
    };
  }

  // 2. Public cached subjects
  const cached = cacheService.get<Subject[]>('public_subjects');
  if (cached && cached.length > 0) {
    const found = cached.find(
      (s) =>
        s.id.toLowerCase() === norm ||
        s.code.toLowerCase() === norm ||
        s.name.toLowerCase() === norm
    );
    if (found) return found;
  }

  // 3. Targeted single-node read from RTDB
  if (isFirebaseConfigured && database) {
    try {
      const snap = await get(ref(database, `subjects/${subjectIdOrCode.trim()}`));
      if (snap.exists()) {
        const data = snap.val();
        return {
          ...data,
          id: subjectIdOrCode.trim(),
          semesterId: data.semesterId || 'sem_5',
          semesterNumber: typeof data.semesterNumber === 'number' ? data.semesterNumber : 5,
        };
      }
    } catch {}
  }

  return null;
}

/**
 * Fetch published study materials from the /publicMaterials node.
 * Binary Base64 content is NOT stored in this node, ensuring fast listing.
 */
export async function getPublicMaterials(limit = 100): Promise<StudyMaterial[]> {
  const cacheKey = `public_materials_limit_${limit}`;
  const cached =
    cacheService.get<StudyMaterial[]>('public_materials') ||
    cacheService.get<StudyMaterial[]>(cacheKey) ||
    cacheService.get<StudyMaterial[]>('public_materials_limit_150') ||
    cacheService.get<StudyMaterial[]>('public_materials_limit_100');

  if (cached && cached.length >= limit) return cached.slice(0, limit);
  if (cached && cached.length > 0) return cached;

  const inFlightKey = `getPublicMaterials_${limit}`;
  const existing = inFlightMetadataRequests.get(inFlightKey);
  if (existing) return existing;

  const fetchPromise = (async () => {
    try {
      let materials: StudyMaterial[] = [];

      if (isFirebaseConfigured && database) {
        try {
          const pubRef = ref(database, 'publicMaterials');
          const q = query(pubRef, orderByChild('createdAt'), limitToLast(limit));
          const snapshot = await get(q);

          if (snapshot.exists()) {
            const data = snapshot.val();
            materials = Object.keys(data)
              .map((id) => ({
                ...data[id],
                id,
              }))
              .filter((m) => m.published === true);
            materials.sort(compareMaterialsAscending);
          }
        } catch (err: unknown) {
          console.warn('Notice reading public materials from RTDB:', err);
        }
      }

      // Fallback to standard initial demo materials if database is empty
      if (materials.length === 0) {
        const demo = await loadDemoMaterials();
        materials = demo.filter((m) => m.published === true).slice(0, limit);
      }

      cacheService.set('public_materials', materials, 120_000);
      cacheService.set(cacheKey, materials, 120_000);
      indexMaterialsInCache(materials);
      return materials;
    } finally {
      inFlightMetadataRequests.delete(inFlightKey);
    }
  })();

  inFlightMetadataRequests.set(inFlightKey, fetchPromise);
  return fetchPromise;
}

/**
 * Fetch a single published material by its unique ID.
 * Checks memory index and cached catalog first for instant 0ms resolution.
 */
export async function getPublicMaterialById(id: string): Promise<StudyMaterial | null> {
  const cacheKey = `material_${id}`;
  const cached = cacheService.get<StudyMaterial>(cacheKey);
  if (cached) return cached;

  // Check if material already exists in cached public catalog
  const catalog =
    cacheService.get<StudyMaterial[]>('public_materials') ||
    cacheService.get<StudyMaterial[]>('public_materials_limit_150') ||
    cacheService.get<StudyMaterial[]>('public_materials_limit_100');

  if (catalog) {
    const found = catalog.find((m) => m.id === id);
    if (found) {
      cacheService.set(cacheKey, found, 180_000);
      return found;
    }
  }

  const inFlightKey = `getPublicMaterialById_${id}`;
  const existing = inFlightMetadataRequests.get(inFlightKey);
  if (existing) return existing;

  const fetchPromise = (async () => {
    try {
      if (isFirebaseConfigured && database) {
        try {
          const materialRef = ref(database, `publicMaterials/${id}`);
          const snapshot = await get(materialRef);

          if (snapshot.exists()) {
            const val = snapshot.val();
            if (val && val.published === true) {
              const material: StudyMaterial = {
                ...val,
                id,
              };
              cacheService.set(cacheKey, material, 180_000);
              return material;
            }
          }
        } catch (err: unknown) {
          console.warn(`Notice fetching material ${id} from RTDB:`, err);
        }
      }

      const demo = await loadDemoMaterials();
      const fallback = demo.find((m) => m.id === id && m.published === true) || null;
      if (fallback) cacheService.set(cacheKey, fallback, 180_000);
      return fallback;
    } finally {
      inFlightMetadataRequests.delete(inFlightKey);
    }
  })();

  inFlightMetadataRequests.set(inFlightKey, fetchPromise);
  return fetchPromise;
}

/**
 * Fetch materials for a specific subject.
 * Reuses catalog cache when available for zero-latency subject navigation.
 */
export async function getPublicMaterialsBySubject(subjectId: string): Promise<StudyMaterial[]> {
  // Hide materials immediately if the subject's semester is currently inactive
  try {
    const activeSemesters = await getPublicSemesters();
    const allSubs = await getAllSubjectsAdmin();
    const targetSub = allSubs.find(
      (s) => s.id === subjectId || s.code.toLowerCase() === subjectId.toLowerCase()
    );
    if (targetSub && !isSubjectSemesterActive(targetSub, activeSemesters)) {
      return [];
    }
  } catch {
    // Proceed if check fails
  }

  const cacheKey = `subject_materials_${subjectId}`;
  const cached =
    cacheService.get<StudyMaterial[]>(cacheKey) ||
    cacheService.get<StudyMaterial[]>(`public_materials_subject_${subjectId}`);
  if (cached && cached.length > 0) return cached;

  // Derive from existing cached catalog if available
  const catalog =
    cacheService.get<StudyMaterial[]>('public_materials') ||
    cacheService.get<StudyMaterial[]>('public_materials_limit_150') ||
    cacheService.get<StudyMaterial[]>('public_materials_limit_100');

  if (catalog && catalog.length > 0) {
    const filtered = catalog.filter((m) => m.subjectId === subjectId);
    if (filtered.length > 0) {
      cacheService.set(cacheKey, filtered, 180_000);
      cacheService.set(`public_materials_subject_${subjectId}`, filtered, 180_000);
      return filtered;
    }
  }

  const inFlightKey = `getPublicMaterialsBySubject_${subjectId}`;
  const existing = inFlightMetadataRequests.get(inFlightKey);
  if (existing) return existing;

  const fetchPromise = (async () => {
    try {

      let materials: StudyMaterial[] = [];

      if (isFirebaseConfigured && database) {
        try {
          const pubRef = ref(database, 'publicMaterials');
          const q = query(pubRef, orderByChild('subjectId'), equalTo(subjectId));
          const snapshot = await get(q);

          if (snapshot.exists()) {
            const data = snapshot.val();
            materials = Object.keys(data)
              .map((id) => ({
                ...data[id],
                id,
              }))
              .filter((m) => m.published === true);
            materials.sort(compareMaterialsAscending);
          }
        } catch (err) {
          console.warn(`Notice fetching materials for subject ${subjectId} from RTDB:`, err);
        }
      }

      // Fallback to standard demo materials for subject
      if (materials.length === 0) {
        const demo = await loadDemoMaterials();
        materials = demo.filter((m) => m.subjectId === subjectId && m.published === true);
      }

      cacheService.set(cacheKey, materials, 120_000);
      cacheService.set(`public_materials_subject_${subjectId}`, materials, 120_000);
      return materials;
    } finally {
      inFlightMetadataRequests.delete(inFlightKey);
    }
  })();

  inFlightMetadataRequests.set(inFlightKey, fetchPromise);
  return fetchPromise;
}

// ==========================================
// RTDB-ONLY PDF BLOB RETRIEVAL & STREAMING
// ==========================================

/**
 * Fetch PDF blob from the isolated /file_blobs partition by blob ID.
 * Tries fast native HTTPS streaming fetch first with progress telemetry,
 * falling back seamlessly to Firebase Realtime Database SDK get().
 */
export async function getMaterialPdfBlob(
  blobId: string,
  onProgress?: (status: string) => void
): Promise<FileBlobRecord | null> {
  if (!blobId) return null;

  // 1. Try fast HTTPS REST fetch (bypasses WebSocket message queue, native HTTP pipeline)
  try {
    const dbUrl = 'https://campusnotes-e62cf-default-rtdb.firebaseio.com';
    const restUrl = `${dbUrl}/file_blobs/${encodeURIComponent(blobId)}.json`;

    const response = await fetch(restUrl);
    if (response.ok) {
      const contentLength = response.headers.get('content-length');
      const totalBytes = contentLength ? parseInt(contentLength, 10) : 0;

      if (response.body && totalBytes > 0 && typeof onProgress === 'function') {
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let receivedBytes = 0;
        let lastReportedPercent = -1;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            receivedBytes += value.length;
            const percent = Math.min(99, Math.round((receivedBytes / totalBytes) * 100));
            if (percent !== lastReportedPercent) {
              lastReportedPercent = percent;
              const mbReceived = (receivedBytes / (1024 * 1024)).toFixed(1);
              const mbTotal = (totalBytes / (1024 * 1024)).toFixed(1);
              onProgress(`Downloading PDF: ${percent}% (${mbReceived} MB / ${mbTotal} MB)...`);
            }
          }
        }

        const concatenated = new Uint8Array(receivedBytes);
        let offset = 0;
        for (const chunk of chunks) {
          concatenated.set(chunk, offset);
          offset += chunk.length;
        }
        chunks.length = 0;

        let record: FileBlobRecord;
        if (typeof Response !== 'undefined') {
          try {
            record = (await new Response(concatenated).json()) as FileBlobRecord;
          } catch {
            const text = new TextDecoder('utf-8').decode(concatenated);
            record = JSON.parse(text) as FileBlobRecord;
          }
        } else {
          const text = new TextDecoder('utf-8').decode(concatenated);
          record = JSON.parse(text) as FileBlobRecord;
        }

        if (record && record.data_base64) {
          return record;
        }
      } else {
        const record = (await response.json()) as FileBlobRecord;
        if (record && record.data_base64) {
          return record;
        }
      }
    }
  } catch (restErr) {
    console.warn(`REST fetch notice for blob ${blobId}, using SDK fallback:`, restErr);
  }

  // 2. Fallback to Firebase Realtime Database SDK get()
  if (database) {
    try {
      onProgress?.('Fetching PDF from database...');
      const blobRef = ref(database, `file_blobs/${blobId}`);
      const snapshot = await get(blobRef);
      if (snapshot.exists()) {
        return snapshot.val() as FileBlobRecord;
      }
    } catch (err) {
      console.error(`Error fetching PDF blob ${blobId} from RTDB:`, err);
      throw err;
    }
  }
  return null;
}

/**
 * Retrieves a PDF blob from session memory, joins an active in-flight request,
 * or initiates an optimized fetch with progress telemetry.
 */
export async function getOrFetchPdfBlob(
  blobId: string,
  onProgress?: (status: string) => void
): Promise<CachedPdfBlob> {
  const cleanId = blobId.trim();
  if (!cleanId) throw new Error('Missing PDF blob identifier.');

  // 1. Check in-memory session cache (0 ms instant response, 0 network)
  const cached = pdfBlobSessionCache.get(cleanId);
  if (cached) {
    onProgress?.('Ready from session cache');
    return cached;
  }

  // 2. Check in-flight requests (deduplicates concurrent preview + download, repeated clicks)
  const existingPromise = inFlightPdfRequests.get(cleanId);
  if (existingPromise) {
    onProgress?.('Preparing download...');
    return await existingPromise;
  }

  // 3. Initiate single optimized fetch and register in flight
  const fetchPromise = (async () => {
    try {
      // Check persistent browser CacheStorage first (0 ms network, loads offline/after reload)
      const cachedDiskBlob = await getFromBrowserPdfCache(cleanId);
      if (cachedDiskBlob) {
        onProgress?.('Loading from local cache...');
        const objectUrl = URL.createObjectURL(cachedDiskBlob);
        const cachedEntry: CachedPdfBlob = {
          blob: cachedDiskBlob,
          objectUrl,
          mimeType: cachedDiskBlob.type || 'application/pdf',
          sizeBytes: cachedDiskBlob.size,
        };
        pdfBlobSessionCache.set(cleanId, cachedEntry);
        objectUrlMemoryCache.set(cleanId, objectUrl);
        return cachedEntry;
      }

      onProgress?.('Fetching document...');

      const blobRecord = await getMaterialPdfBlob(cleanId, onProgress);
      if (!blobRecord || !blobRecord.data_base64) {
        throw new Error(
          'The requested PDF document could not be retrieved from the database or access was denied.'
        );
      }

      onProgress?.('Preparing file...');

      // Fast Base64 decoding with typed array lookup table (zero-string allocation)
      const mimeType = blobRecord.mime_type || 'application/pdf';
      const blob = base64ToBlob(blobRecord.data_base64, mimeType);
      const objectUrl = URL.createObjectURL(blob);

      // Immediately free the multi-megabyte base64 string from memory
      blobRecord.data_base64 = '';

      const cachedEntry: CachedPdfBlob = {
        blob,
        objectUrl,
        fileName: blobRecord.file_name,
        mimeType,
        sizeBytes: blob.size,
      };

      // Store in session cache
      pdfBlobSessionCache.set(cleanId, cachedEntry);
      objectUrlMemoryCache.set(cleanId, objectUrl);

      // Store in persistent browser cache if published public material
      if (blobRecord.published !== false && !auth?.currentUser) {
        putToBrowserPdfCache(cleanId, blob).catch(() => {});
      }

      return cachedEntry;
    } finally {
      inFlightPdfRequests.delete(cleanId);
    }
  })();

  inFlightPdfRequests.set(cleanId, fetchPromise);
  return await fetchPromise;
}

/**
 * Helper to determine if a material is stored in Cloudflare R2
 */
export function isR2Material(material?: Partial<StudyMaterial> | null): boolean {
  if (!material) return false;
  if (material.storageProvider === 'r2') return true;
  if (material.r2Key && typeof material.r2Key === 'string' && material.r2Key.trim().length > 0) return true;
  if (material.storagePath && typeof material.storagePath === 'string' && material.storagePath.startsWith('r2://')) return true;
  if (material.downloadUrl && typeof material.downloadUrl === 'string') {
    if (material.downloadUrl.startsWith('r2://') || material.downloadUrl.includes('workers.dev')) {
      return true;
    }
  }
  return false;
}

/**
 * Construct the canonical R2 Worker URL for a given material
 */
export function getR2PdfUrl(materialId: string, options?: { download?: boolean }): string {
  const baseUrl = (R2_WORKER_URL || DEFAULT_R2_WORKER_URL).replace(/\/+$/, '');
  const downloadParam = options?.download ? '?download=1' : '';
  return `${baseUrl}/materials/${encodeURIComponent(materialId)}/pdf${downloadParam}`;
}

/**
 * Retrieves a PDF blob stored in Cloudflare R2:
 * Uses fast native HTTP streaming fetch with progress telemetry and memory caching.
 * Attaches admin authorization header when available to allow previewing unpublished drafts.
 */
export async function getOrFetchR2PdfBlob(
  material: StudyMaterial,
  onProgress?: (status: string) => void
): Promise<CachedPdfBlob> {
  const cacheKey = material.r2Key || `r2_${material.id}`;

  // 1. Check in-memory session cache (0 ms instant response, 0 network)
  const cached =
    pdfBlobSessionCache.get(cacheKey) ||
    (material.id ? pdfBlobSessionCache.get(material.id) : undefined) ||
    (material.id ? pdfBlobSessionCache.get(`r2_${material.id}`) : undefined);
  if (cached) {
    onProgress?.('Ready from session cache');
    return cached;
  }

  // 2. Check in-flight requests (deduplicates concurrent preview + download)
  const existingPromise = inFlightPdfRequests.get(cacheKey);
  if (existingPromise) {
    onProgress?.('Preparing download...');
    return await existingPromise;
  }

  // 3. Initiate single optimized fetch and register in flight
  const fetchPromise = (async () => {
    try {
      const isPublished = material.published !== false;
      const isPublic = isPublished && !auth?.currentUser;

      // Check persistent browser CacheStorage if public/published
      if (isPublic) {
        const cachedDiskBlob = await getFromBrowserPdfCache(cacheKey);
        if (cachedDiskBlob) {
          onProgress?.('Loading from local cache...');
          const objectUrl = URL.createObjectURL(cachedDiskBlob);
          const ext = getFileExtension(material.fileName) || 'pdf';
          const safeFilename =
            material.fileName || `${sanitizeFilename(material.title || 'study_material')}.${ext}`;
          const formatInfo = getFileFormatInfo(safeFilename);
          const cachedEntry: CachedPdfBlob = {
            blob: cachedDiskBlob,
            objectUrl,
            fileName: safeFilename,
            mimeType: cachedDiskBlob.type || formatInfo.mimeType,
            sizeBytes: cachedDiskBlob.size,
          };
          pdfBlobSessionCache.set(cacheKey, cachedEntry);
          if (material.id) {
            pdfBlobSessionCache.set(material.id, cachedEntry);
            pdfBlobSessionCache.set(`r2_${material.id}`, cachedEntry);
          }
          objectUrlMemoryCache.set(cacheKey, objectUrl);
          return cachedEntry;
        }
      }

      onProgress?.('Fetching document...');
      const targetUrl = material.r2Url || getR2PdfUrl(material.id);

      const headers: Record<string, string> = {};
      if (auth?.currentUser) {
        try {
          const token = await auth.currentUser.getIdToken();
          if (token) headers['Authorization'] = `Bearer ${token}`;
        } catch {
          // Public view
        }
      }

      const response = await fetch(targetUrl, { headers });
      if (!response.ok) {
        if (response.status === 403) {
          throw new Error('Access denied: This study material is unpublished or restricted.');
        }
        if (response.status === 404) {
          throw new Error('The requested PDF document was not found in Cloudflare R2 storage.');
        }
        throw new Error(`Failed to download PDF document from storage (HTTP ${response.status}).`);
      }

      const contentType = response.headers.get('content-type') || '';
      const formatInfo = getFileFormatInfo(material.fileName);
      const mimeType = contentType && !contentType.includes('text/html') ? contentType : formatInfo.mimeType;

      onProgress?.('Preparing file...');
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const ext = getFileExtension(material.fileName) || 'pdf';
      const safeFilename =
        material.fileName || `${sanitizeFilename(material.title || 'study_material')}.${ext}`;

      const cachedEntry: CachedPdfBlob = {
        blob,
        objectUrl,
        fileName: safeFilename,
        mimeType,
        sizeBytes: blob.size,
      };

      // Store in session cache
      pdfBlobSessionCache.set(cacheKey, cachedEntry);
      if (material.id) {
        pdfBlobSessionCache.set(material.id, cachedEntry);
        pdfBlobSessionCache.set(`r2_${material.id}`, cachedEntry);
      }
      objectUrlMemoryCache.set(cacheKey, objectUrl);

      // Store in persistent browser cache ONLY for public published materials
      if (isPublic) {
        putToBrowserPdfCache(cacheKey, blob).catch(() => {});
      }

      return cachedEntry;
    } finally {
      inFlightPdfRequests.delete(cacheKey);
    }
  })();

  inFlightPdfRequests.set(cacheKey, fetchPromise);
  return await fetchPromise;
}

/**
 * Helper to safely extract blob ID from any material object representation
 */
export function extractBlobId(
  material?: { blobId?: string; storagePath?: string; downloadUrl?: string } | null
): string | null {
  if (!material) return null;
  if (material.blobId && typeof material.blobId === 'string' && material.blobId.trim()) {
    return material.blobId.trim();
  }
  if (material.storagePath && typeof material.storagePath === 'string') {
    if (material.storagePath.startsWith('rtdb://file_blobs/')) {
      return material.storagePath.replace('rtdb://file_blobs/', '').trim();
    }
    if (material.storagePath.startsWith('rtdb://')) {
      return material.storagePath.replace('rtdb://', '').trim();
    }
  }
  if (material.downloadUrl && typeof material.downloadUrl === 'string') {
    if (material.downloadUrl.startsWith('rtdb://file_blobs/')) {
      return material.downloadUrl.replace('rtdb://file_blobs/', '').trim();
    }
    if (material.downloadUrl.startsWith('rtdb://')) {
      return material.downloadUrl.replace('rtdb://', '').trim();
    }
  }
  return null;
}

/**
 * Sanitizes a filename for cross-platform file saving
 */
export function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/_+/g, '_');
}

/**
 * Resolves a preview and download URL for any material.
 * - If stored in Cloudflare R2: streams from R2 Worker directly.
 * - If stored as Base64 in RTDB (/file_blobs/): fetches on demand, decodes to Blob, creates a blob: URL.
 * - If legacy URL (/demo-pdfs/ or external HTTP): returns the URL directly.
 */
export async function fetchPdfBlobUrl(
  material: StudyMaterial,
  onProgress?: (status: string) => void
): Promise<string> {
  // 0. Instant session memory cache check (0 ms, 0 network)
  const instantCachedUrl = getCachedPdfUrl(material);
  if (instantCachedUrl) {
    return instantCachedUrl;
  }

  // 1. Direct path for local demo PDFs
  if (material.downloadUrl && material.downloadUrl.startsWith('/demo-pdfs/')) {
    return material.downloadUrl;
  }

  // 2. Direct path for Cloudflare R2 materials
  if (isR2Material(material)) {
    try {
      const cachedEntry = await getOrFetchR2PdfBlob(material, onProgress);
      return cachedEntry.objectUrl;
    } catch (r2Err) {
      const fallbackBlobId = extractBlobId(material);
      if (fallbackBlobId) {
        console.warn('R2 preview fetch failed, falling back to Firebase RTDB storage:', r2Err);
        onProgress?.('Cloudflare R2 unavailable, falling back to Firebase storage...');
      } else {
        throw r2Err;
      }
    }
  }

  // 3. Resolve blobId from material metadata
  let blobId = extractBlobId(material);

  // If blobId wasn't found in current object, check the database for fresh metadata
  if (!blobId && database && material.id) {
    try {
      const pubSnap = await get(ref(database, `publicMaterials/${material.id}`));
      if (pubSnap.exists()) {
        const val = pubSnap.val();
        if (isR2Material(val)) {
          try {
            const cachedEntry = await getOrFetchR2PdfBlob({ ...material, ...val }, onProgress);
            return cachedEntry.objectUrl;
          } catch (r2Err) {
            console.warn('R2 preview fetch failed for fresh metadata, falling back to RTDB blob:', r2Err);
            blobId = extractBlobId(val);
          }
        } else {
          blobId = extractBlobId(val);
        }
      } else {
        const matSnap = await get(ref(database, `materials/${material.id}`)).catch(() => null);
        if (matSnap && matSnap.exists()) {
          const val = matSnap.val();
          if (isR2Material(val)) {
            try {
              const cachedEntry = await getOrFetchR2PdfBlob({ ...material, ...val }, onProgress);
              return cachedEntry.objectUrl;
            } catch (r2Err) {
              console.warn('R2 preview fetch failed for fresh private metadata, falling back to RTDB blob:', r2Err);
              blobId = extractBlobId(val);
            }
          } else {
            blobId = extractBlobId(val);
          }
        }
      }
    } catch {
      // Ignore network fallback error
    }
  }

  if (blobId) {
    const cachedEntry = await getOrFetchPdfBlob(blobId, onProgress);
    return cachedEntry.objectUrl;
  }

  // 4. Fallback to existing downloadUrl if valid HTTP URL
  if (material.downloadUrl && material.downloadUrl.startsWith('http')) {
    return material.downloadUrl;
  }

  const err = new Error('PDF document content could not be located in storage.');
  healthMonitorService.recordPdfOperation('PREVIEW', false, {
    materialId: material.id,
    fileName: material.fileName,
    error: err.message,
  });
  throw err;
}

/**
 * Safely downloads a study material for public or admin users:
 * 1. Checks if it's a local demo PDF or external HTTP URL.
 * 2. Checks if stored in Cloudflare R2 -> streams from R2 Worker directly.
 * 3. Extracts blobId directly from materialInput without extra database roundtrips.
 * 4. Reuses already downloaded blob from session cache (0 ms instant download) or joins in-flight request.
/**
 * Programmatically triggers a file download in the browser with maximum cross-browser reliability
 */
export function triggerBrowserDownload(url: string, filename: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    if (link.parentNode) {
      document.body.removeChild(link);
    }
  }, 100);
}

/**
 * Safely downloads a study material for public or admin users:
 * 1. Checks if it's a local demo PDF or external HTTP URL.
 * 2. Checks if stored in Cloudflare R2 -> streams from R2 Worker directly.
 * 3. Extracts blobId directly from materialInput without extra database roundtrips.
 * 4. Reuses already downloaded blob from session cache (0 ms instant download) or joins in-flight request.
 * 5. Triggers programmatic browser download without popup blockers (no target=_blank).
 */
export async function downloadStudyMaterial(
  materialInput: StudyMaterial,
  onProgress?: (status: string) => void
): Promise<void> {
  const downloadId = materialInput.id || materialInput.blobId || materialInput.r2Key || 'default';

  // Rapid double-click debounce (1500 ms) to prevent duplicate downloads from repeated taps
  const now = Date.now();
  const lastDownloadTime = recentDownloadTimestamps.get(downloadId);
  if (lastDownloadTime && now - lastDownloadTime < DOWNLOAD_DEBOUNCE_MS) {
    return;
  }
  recentDownloadTimestamps.set(downloadId, now);

  // In-flight deduplication: join active in-progress download for the same document
  const existingDownload = inFlightDownloads.get(downloadId);
  if (existingDownload) {
    return await existingDownload;
  }

  const downloadPromise = (async () => {
    try {
      let safeFilename =
        materialInput.fileName ||
        `${sanitizeFilename(materialInput.title || 'study_material')}.pdf`;

      // Step 0: Instant session memory cache check (0 ms instant download without network)
      const instantCachedUrl = getCachedPdfUrl(materialInput);
      if (instantCachedUrl) {
        const link = document.createElement('a');
        link.href = instantCachedUrl;
        link.download = safeFilename;
        link.rel = 'noopener noreferrer';
        document.body.appendChild(link);
        link.click();
        setTimeout(() => {
          if (link.parentNode) document.body.removeChild(link);
        }, 100);
        healthMonitorService.recordPdfOperation('DOWNLOAD', true, {
          materialId: materialInput.id,
          fileName: safeFilename,
        });
        return;
      }

      // Step 1: Handle static demo PDFs (/demo-pdfs/...)
      if (materialInput.downloadUrl && materialInput.downloadUrl.startsWith('/demo-pdfs/')) {
        triggerBrowserDownload(materialInput.downloadUrl, safeFilename);
        healthMonitorService.recordPdfOperation('DOWNLOAD', true, {
          materialId: materialInput.id,
          fileName: safeFilename,
        });
        return;
      }

      // Step 2: Handle external HTTP URLs (excluding R2 worker routes which are handled below)
      if (
        materialInput.downloadUrl &&
        materialInput.downloadUrl.startsWith('http') &&
        !materialInput.downloadUrl.includes('workers.dev')
      ) {
        triggerBrowserDownload(materialInput.downloadUrl, safeFilename);
        healthMonitorService.recordPdfOperation('DOWNLOAD', true, {
          materialId: materialInput.id,
          fileName: safeFilename,
        });
        return;
      }

      // Step 2.5: Handle Cloudflare R2 Storage Provider
      if (isR2Material(materialInput)) {
        try {
          const isPublished = materialInput.published !== false;

          // Optimized Direct Path: For published materials, stream directly from the edge Worker
          // to native browser disk. This eliminates multi-MB JS memory buffering (response.blob()),
          // avoids duplicate memory copies, and initiates browser download immediately at TTFB.
          if (isPublished) {
            onProgress?.('Starting download...');
            const downloadUrl = getR2PdfUrl(materialInput.id, { download: true });
            triggerBrowserDownload(downloadUrl, safeFilename);

            healthMonitorService.recordPdfOperation('DOWNLOAD', true, {
              materialId: materialInput.id,
              fileName: safeFilename,
            });
            return;
          }

          // For unpublished draft materials (admin only), fetch with Authorization Bearer header
          // and trigger download safely from the cached Blob URL without exposing tokens in URLs.
          onProgress?.('Preparing draft document...');
          const cachedEntry = await getOrFetchR2PdfBlob(materialInput, onProgress);

          const r2Filename =
            materialInput.fileName ||
            cachedEntry.fileName ||
            safeFilename;

          triggerBrowserDownload(cachedEntry.objectUrl, r2Filename);

          healthMonitorService.recordPdfOperation('DOWNLOAD', true, {
            materialId: materialInput.id,
            fileName: r2Filename,
          });
          return;
        } catch (r2Err) {
          const fallbackBlobId = extractBlobId(materialInput);
          if (fallbackBlobId) {
            console.warn('R2 download failed, falling back to Firebase RTDB storage:', r2Err);
            onProgress?.('Falling back to database storage...');
            // Proceed to Step 3 below
          } else {
            throw r2Err;
          }
        }
      }

      // Step 3: Extract blobId without redundant database query if already present
      let blobId = extractBlobId(materialInput);
      let freshMaterial = materialInput;

      // Only if blobId is missing, query RTDB metadata
      if (!blobId && database && materialInput.id) {
        try {
          const pubSnap = await get(ref(database, `publicMaterials/${materialInput.id}`));
          if (pubSnap.exists()) {
            const val = pubSnap.val();
            if (isR2Material(val)) {
              try {
                return await downloadStudyMaterial({ ...materialInput, ...val }, onProgress);
              } catch (r2Err) {
                console.warn('R2 download failed for fresh metadata, falling back to RTDB blob:', r2Err);
                freshMaterial = { ...materialInput, ...val };
                blobId = extractBlobId(freshMaterial);
              }
            } else {
              freshMaterial = { ...materialInput, ...val };
              blobId = extractBlobId(freshMaterial);
            }
          } else {
            const privSnap = await get(ref(database, `materials/${materialInput.id}`)).catch(() => null);
            if (privSnap && privSnap.exists()) {
              const val = privSnap.val();
              if (isR2Material(val)) {
                try {
                  return await downloadStudyMaterial({ ...materialInput, ...val }, onProgress);
                } catch (r2Err) {
                  console.warn('R2 download failed for fresh private metadata, falling back to RTDB blob:', r2Err);
                  freshMaterial = { ...materialInput, ...val };
                  blobId = extractBlobId(freshMaterial);
                }
              } else {
                freshMaterial = { ...materialInput, ...val };
                blobId = extractBlobId(freshMaterial);
              }
            }
          }
        } catch {
          // Proceed with passed input
        }
      }

      if (!blobId) {
        throw new Error('This study material does not have an associated PDF document in storage.');
      }

      // Step 4: Fetch (or reuse from session cache / active in-flight download)
      const cachedEntry = await getOrFetchPdfBlob(blobId, onProgress);

      onProgress?.('Starting download...');

      // Step 5: Programmatic browser download
      const ext = getFileExtension(freshMaterial.fileName) || 'pdf';
      safeFilename =
        freshMaterial.fileName ||
        cachedEntry.fileName ||
        `${sanitizeFilename(freshMaterial.title || 'study_material')}.${ext}`;

      triggerBrowserDownload(cachedEntry.objectUrl, safeFilename);

      // Record successful download
      healthMonitorService.recordPdfOperation('DOWNLOAD', true, {
        materialId: freshMaterial.id,
        fileName: safeFilename,
      });
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      healthMonitorService.recordPdfOperation('DOWNLOAD', false, {
        materialId: materialInput.id,
        fileName: materialInput.fileName,
        error: errorMsg,
      });
      throw err;
    } finally {
      inFlightDownloads.delete(downloadId);
    }
  })();

  inFlightDownloads.set(downloadId, downloadPromise);
  return await downloadPromise;
}

// ==========================================
// ADMIN METHODS (Strictly Authorized)
// ==========================================
// SEMESTER MANAGEMENT (DYNAMIC CRUD)
// ==========================================

export const DEFAULT_SEMESTER_5: Semester = {
  id: 'sem_5',
  number: 5,
  name: 'Semester 5',
  description: 'Computer Science and Engineering Semester 5 curriculum',
  active: true,
  createdAt: 1704067200000,
  updatedAt: 1704067200000,
};

export const DEFAULT_INITIAL_SEMESTERS: Semester[] = [
  { id: 'sem_1', number: 1, name: 'Semester 1', description: 'First Year Semester 1 curriculum', active: true, createdAt: 1704067200000, updatedAt: 1704067200000 },
  { id: 'sem_2', number: 2, name: 'Semester 2', description: 'First Year Semester 2 curriculum', active: true, createdAt: 1704067200000, updatedAt: 1704067200000 },
  { id: 'sem_3', number: 3, name: 'Semester 3', description: 'Second Year Semester 3 curriculum', active: true, createdAt: 1704067200000, updatedAt: 1704067200000 },
  { id: 'sem_4', number: 4, name: 'Semester 4', description: 'Second Year Semester 4 curriculum', active: true, createdAt: 1704067200000, updatedAt: 1704067200000 },
  DEFAULT_SEMESTER_5,
  { id: 'sem_6', number: 6, name: 'Semester 6', description: 'Third Year Semester 6 curriculum', active: true, createdAt: 1704067200000, updatedAt: 1704067200000 },
];

export const LOCAL_SEMESTERS_STORAGE_KEY = 'cn_local_semesters';

/**
 * Evaluates whether a subject belongs to an active semester.
 * Handles semesterId match, semesterNumber match, and legacy fallback for Semester 5.
 */
export function isSubjectSemesterActive(
  subject: Subject,
  activeSemesters: Semester[]
): boolean {
  if (!activeSemesters || activeSemesters.length === 0) return false;

  // 1. Direct semesterId match
  if (subject.semesterId) {
    const sem = activeSemesters.find((s) => s.id === subject.semesterId);
    if (sem) return sem.active !== false;
  }

  // 2. Direct semesterNumber match
  if (typeof subject.semesterNumber === 'number') {
    const sem = activeSemesters.find((s) => s.number === subject.semesterNumber);
    if (sem) return sem.active !== false;
  }

  // 3. Backward compatibility: if no semesterId and no semesterNumber, defaults to Semester 5
  if (!subject.semesterId && (subject.semesterNumber === undefined || subject.semesterNumber === null)) {
    const sem5 = activeSemesters.find((s) => s.id === 'sem_5' || s.number === 5);
    return Boolean(sem5 && sem5.active !== false);
  }

  return false;
}

export interface SaveSemesterResult {
  cloudSynced: boolean;
  localOnly?: boolean;
}

/**
 * Checks whether the current user is an authorized administrator.
 * Validates active Firebase Auth token against authorized admin list, or
 * active verified admin session in browser sessionStorage.
 */
export function isUserAuthorizedAdmin(): boolean {
  // 1. Check active Firebase Auth user
  if (auth && auth.currentUser) {
    const email = auth.currentUser.email?.toLowerCase();
    if (email && AUTHORIZED_ADMIN_EMAILS.some((e) => e.toLowerCase() === email)) {
      return true;
    }
    if (auth.currentUser.uid === 'xCyTNtjZdHPW7a51dlNGjBK3aAk1') {
      return true;
    }
  }

  // 2. Check active verified admin session in browser sessionStorage
  if (typeof window !== 'undefined') {
    try {
      const raw = sessionStorage.getItem('cn_dev_admin_session');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.isAuthorizedAdmin === true) {
          return true;
        }
      }
    } catch {
      // Ignore sessionStorage parse errors
    }
  }

  // 3. Fallback for Node.js test environments when running test scripts
  if (
    typeof window === 'undefined' &&
    typeof globalThis !== 'undefined' &&
    (globalThis as unknown as { process?: { env?: Record<string, string> } }).process?.env?.NODE_ENV === 'test'
  ) {
    return true;
  }

  return false;
}

/**
 * Retrieve semesters saved in local storage (for offline resilience and local dev)
 */
export function getLocalSemesters(): Semester[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(LOCAL_SEMESTERS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    // Ignore storage parse errors
  }
  return [];
}

/**
 * Save or update a semester in local storage
 */
export function saveLocalSemester(semester: Semester): void {
  if (typeof window === 'undefined') return;
  try {
    const list = getLocalSemesters();
    const idx = list.findIndex((s) => s.id === semester.id);
    if (idx >= 0) {
      list[idx] = semester;
    } else {
      list.push(semester);
    }
    localStorage.setItem(LOCAL_SEMESTERS_STORAGE_KEY, JSON.stringify(list));
    window.dispatchEvent(new CustomEvent('cn_semesters_changed', { detail: { semester } }));
  } catch {
    // Ignore storage quota errors
  }
}

export const LOCAL_DELETED_SEMESTERS_KEY = 'cn_local_deleted_semesters';

export function getDeletedSemesterIds(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = localStorage.getItem(LOCAL_DELETED_SEMESTERS_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return new Set(arr);
    }
  } catch {
    // Ignore storage parse errors
  }
  return new Set();
}

export function markSemesterDeleted(semesterId: string): void {
  if (typeof window === 'undefined') return;
  try {
    const set = getDeletedSemesterIds();
    set.add(semesterId);
    localStorage.setItem(LOCAL_DELETED_SEMESTERS_KEY, JSON.stringify(Array.from(set)));
  } catch {
    // Ignore
  }
}

export function unmarkSemesterDeleted(semesterId: string): void {
  if (typeof window === 'undefined') return;
  try {
    const set = getDeletedSemesterIds();
    set.delete(semesterId);
    localStorage.setItem(LOCAL_DELETED_SEMESTERS_KEY, JSON.stringify(Array.from(set)));
  } catch {
    // Ignore
  }
}

/**
 * Remove a semester from local storage
 */
export function removeLocalSemester(semesterId: string): void {
  if (typeof window === 'undefined') return;
  try {
    const list = getLocalSemesters().filter((s) => s.id !== semesterId);
    localStorage.setItem(LOCAL_SEMESTERS_STORAGE_KEY, JSON.stringify(list));
    window.dispatchEvent(new CustomEvent('cn_semesters_changed', { detail: { semesterId } }));
  } catch {
    // Ignore
  }
}

/**
 * Fetch all active semesters for public display.
 * Merges default Semester 5, local storage semesters, and cloud database semesters.
 */
export async function getPublicSemesters(): Promise<Semester[]> {
  const cacheKey = 'public_semesters';
  const cached = cacheService.get<Semester[]>(cacheKey);
  if (cached && cached.length > 0) return cached;

  const inFlightKey = 'getPublicSemesters';
  const existing = inFlightMetadataRequests.get(inFlightKey);
  if (existing) return existing;

  const fetchPromise = (async () => {
    try {
      const deletedIds = getDeletedSemesterIds();
      const map = new Map<string, Semester>();
      for (const s of DEFAULT_INITIAL_SEMESTERS) {
        if (!deletedIds.has(s.id)) {
          map.set(s.id, s);
        }
      }

      for (const s of getLocalSemesters()) {
        if (!deletedIds.has(s.id)) {
          map.set(s.id, s);
        }
      }

      if (isFirebaseConfigured && database) {
        try {
          const semestersRef = ref(database, 'semesters');
          const snapshot = await get(semestersRef);
          if (snapshot.exists()) {
            const data = snapshot.val();
            for (const [id, item] of Object.entries(data as Record<string, any>)) {
              if (!deletedIds.has(id)) {
                map.set(id, {
                  ...item,
                  id,
                  number: Number(item.number) || 5,
                });
              }
            }
          }
        } catch (err: unknown) {
          console.warn('Notice reading public semesters from RTDB:', err);
        }
      }

      const activeSemesters = Array.from(map.values())
        .filter((s) => s.active !== false)
        .sort((a, b) => a.number - b.number);

      cacheService.set(cacheKey, activeSemesters, 180_000);
      return activeSemesters;
    } finally {
      inFlightMetadataRequests.delete(inFlightKey);
    }
  })();

  inFlightMetadataRequests.set(inFlightKey, fetchPromise);
  return fetchPromise;
}

/**
 * Fetch all semesters for admin management (including inactive).
 * Merges default Semester 5, local storage semesters, and cloud database semesters.
 */
export async function getAllSemestersAdmin(): Promise<Semester[]> {
  const deletedIds = getDeletedSemesterIds();
  const map = new Map<string, Semester>();
  for (const s of DEFAULT_INITIAL_SEMESTERS) {
    if (!deletedIds.has(s.id)) {
      map.set(s.id, s);
    }
  }

  for (const s of getLocalSemesters()) {
    if (!deletedIds.has(s.id)) {
      map.set(s.id, s);
    }
  }

  if (database) {
    try {
      const semestersRef = ref(database, 'semesters');
      const snapshot = await get(semestersRef);
      if (snapshot.exists()) {
        const data = snapshot.val();
        for (const [id, item] of Object.entries(data as Record<string, any>)) {
          if (!deletedIds.has(id)) {
            map.set(id, {
              ...item,
              id,
              number: Number(item.number) || 5,
            });
          }
        }
      }
    } catch (err) {
      console.warn('Notice reading admin semesters from RTDB:', err);
    }
  }

  return Array.from(map.values()).sort((a, b) => a.number - b.number);
}

/**
 * Create or update a semester.
 * Validates inputs, prevents duplicate numbers, enforces administrator authorization,
 * synchronizes to cloud RTDB, and provides local persistence for local development.
 */
export async function saveSemester(
  semester: Omit<Semester, 'createdAt' | 'updatedAt'>,
  isEdit = false
): Promise<SaveSemesterResult> {
  if (!isUserAuthorizedAdmin()) {
    throw new Error('Unauthorized: Administrator privilege required to modify semesters.');
  }

  const semNum = Math.floor(Number(semester.number));
  if (isNaN(semNum) || semNum <= 0) {
    throw new Error('Semester number must be a valid positive number (e.g. 1, 2, 5, 6).');
  }

  const name = (semester.name || '').trim();
  if (!name) {
    throw new Error('Semester display name is required.');
  }

  // Duplicate check
  const allSemesters = await getAllSemestersAdmin();
  const duplicate = allSemesters.find(
    (s) => s.number === semNum && s.id !== semester.id
  );
  if (duplicate) {
    throw new Error(
      `Semester ${semNum} already exists with name "${duplicate.name}". Duplicate semester numbers are not permitted.`
    );
  }

  const now = Date.now();
  const savedSemester: Semester = {
    id: semester.id,
    number: semNum,
    name,
    description: semester.description?.trim() || '',
    active: semester.active !== false,
    createdAt: (semester as Partial<Semester>).createdAt || now,
    updatedAt: now,
  };

  let cloudSynced = false;

  if (database) {
    const semesterRef = ref(database, `semesters/${semester.id}`);
    const payload = {
      number: semNum,
      name,
      description: semester.description?.trim() || '',
      active: semester.active !== false,
      updatedAt: now,
    };

    try {
      if (isEdit) {
        await update(semesterRef, payload);
      } else {
        await set(semesterRef, {
          ...payload,
          createdAt: now,
        });
      }
      cloudSynced = true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('PERMISSION_DENIED') || msg.includes('Permission denied')) {
        console.warn(
          '[Notice] Firebase Realtime Database returned PERMISSION_DENIED for /semesters. ' +
          'To enable cloud sync across all devices, deploy database.rules.json in Firebase Console -> Realtime Database -> Rules. ' +
          'Persisting semester to local administrator storage for local development.'
        );
      } else {
        throw err;
      }
    }
  }

  // Persist locally for immediate availability and resilience
  unmarkSemesterDeleted(savedSemester.id);
  saveLocalSemester(savedSemester);
  cacheService.invalidate('public_semesters');
  cacheService.invalidate('public_subjects');
  cacheService.invalidatePrefix('public_materials');
  cacheService.invalidatePrefix('subject_materials_');
  sharedSemestersState.latestData = null;
  sharedSubjectsState.latestData = null;

  return { cloudSynced, localOnly: !cloudSynced };
}

/**
 * Delete a semester safely: blocks if any subjects or materials are associated.
 * Requires administrator privileges.
 */
export async function deleteSemester(semesterId: string): Promise<void> {
  if (!isUserAuthorizedAdmin()) {
    throw new Error('Unauthorized: Administrator privilege required to delete semesters.');
  }

  // Find the semester being deleted to check by id and number
  const allSemesters = await getAllSemestersAdmin();
  const targetSem = allSemesters.find((s) => s.id === semesterId);
  const semNum = targetSem ? targetSem.number : null;

  // Check subjects assigned to this semester
  const allSubjects = await getAllSubjectsAdmin();
  const associatedSubjects = allSubjects.filter((s) => {
    if (s.semesterId === semesterId) return true;
    if (semNum !== null && s.semesterNumber === semNum) return true;
    if (semesterId === 'sem_5' && (!s.semesterId || s.semesterId === 'sem_5')) return true;
    return false;
  });

  if (associatedSubjects.length > 0) {
    const names = associatedSubjects.map((s) => `${s.code} (${s.name})`).slice(0, 3).join(', ');
    const extra = associatedSubjects.length > 3 ? ` and ${associatedSubjects.length - 3} more` : '';
    throw new Error(
      `Cannot delete semester: ${associatedSubjects.length} subject(s) are assigned to it [${names}${extra}]. Please reassign or delete these subjects first.`
    );
  }

  // Mark deleted
  markSemesterDeleted(semesterId);

  // Remove locally
  removeLocalSemester(semesterId);

  // Attempt remove from cloud database
  if (database) {
    try {
      await remove(ref(database, `semesters/${semesterId}`));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('PERMISSION_DENIED') && !msg.includes('Permission denied')) {
        throw err;
      }
      console.warn('[Notice] Cloud delete returned PERMISSION_DENIED; removed from local storage.');
    }
  }

  cacheService.invalidate('public_semesters');
  cacheService.invalidate('public_subjects');
  cacheService.invalidatePrefix('public_materials');
  cacheService.invalidatePrefix('subject_materials_');
  sharedSemestersState.latestData = null;
  sharedSubjectsState.latestData = null;
}

// ==========================================
// SUBJECT MANAGEMENT
// ==========================================

/**
 * Fetch all subjects including inactive, sanitized for official subjects
 */
export async function getAllSubjectsAdmin(): Promise<Subject[]> {
  let subjectsList: Subject[] = [];

  if (database) {
    try {
      const subjectsRef = ref(database, 'subjects');
      const snapshot = await get(subjectsRef);

      if (snapshot.exists()) {
        const data = snapshot.val();
        subjectsList = Object.keys(data).map((id) => ({
          ...data[id],
          id,
          semesterId: data[id].semesterId || 'sem_5',
          semesterNumber: typeof data[id].semesterNumber === 'number' ? data[id].semesterNumber : 5,
        }));
      }
    } catch (err) {
      console.warn('Notice reading admin subjects from RTDB:', err);
    }
  }

  // Fallback to official subjects if database is empty
  if (subjectsList.length === 0) {
    const now = Date.now();
    subjectsList = OFFICIAL_CSE_SUBJECTS.map((s) => ({
      ...s,
      semesterId: s.semesterId || 'sem_5',
      semesterNumber: s.semesterNumber ?? 5,
      createdAt: now,
      updatedAt: now,
    }));
  }

  return sanitizeSubjects(subjectsList).sort((a, b) => a.code.localeCompare(b.code));
}

/**
 * Create or save a subject with dynamic semester association
 */
export async function saveSubject(
  subject: Omit<Subject, 'createdAt' | 'updatedAt'>,
  isEdit = false
): Promise<void> {
  if (!database) throw new Error('Database not initialized');

  const now = Date.now();
  const subjectRef = ref(database, `subjects/${subject.id}`);
  const semesterId = subject.semesterId || 'sem_5';
  const semesterNumber =
    typeof subject.semesterNumber === 'number'
      ? subject.semesterNumber
      : Number(semesterId.replace(/^sem_/, '')) || 5;

  const subjectData = {
    name: subject.name.trim(),
    code: subject.code.trim().toUpperCase(),
    semesterId,
    semesterNumber,
    description: subject.description?.trim() || '',
    active: subject.active,
    updatedAt: now,
  };

  if (isEdit) {
    await update(subjectRef, subjectData);
  } else {
    await set(subjectRef, {
      ...subjectData,
      createdAt: now,
    });
  }

  cacheService.invalidate('public_subjects');
}

/**
 * Delete a subject after confirming no active materials link to it
 */
export async function deleteSubject(subjectId: string): Promise<void> {
  if (!database) throw new Error('Database not initialized');

  const allMaterials = await getAllMaterialsAdmin();
  const associated = allMaterials.filter((m) => m.subjectId === subjectId);

  if (associated.length > 0) {
    throw new Error(
      `Cannot delete subject: ${associated.length} study material(s) are associated with this subject. Please delete or reassign them first.`
    );
  }

  await remove(ref(database, `subjects/${subjectId}`));
  cacheService.invalidate('public_subjects');
}

/**
 * Fetch all materials for administrator (both published and drafts).
 * Base64 content is isolated under /file_blobs and is NOT loaded here.
 */
export async function getAllMaterialsAdmin(): Promise<StudyMaterial[]> {
  if (!database) return await loadDemoMaterials();

  try {
    const materialsRef = ref(database, 'materials');
    const snapshot = await get(materialsRef);

    if (!snapshot.exists()) return await loadDemoMaterials();

    const data = snapshot.val();
    const list: StudyMaterial[] = Object.keys(data).map((id) => ({
      ...data[id],
      id,
    }));

    if (list.length === 0) return await loadDemoMaterials();

    list.sort(compareMaterialsAscending);
    return list;
  } catch (err: unknown) {
    console.warn('Notice reading admin materials from RTDB, using demo catalog:', err);
    return await loadDemoMaterials();
  }
}

/**
 * Upload PDF directly to Cloudflare R2 via the Cloudflare Worker API.
 * Uses native XMLHttpRequest to report accurate upload progress telemetry.
 */
export async function uploadPdfToR2(
  file: File,
  materialId: string,
  onProgress?: (percent: number, bytesTransferred: number, totalBytes: number) => void
): Promise<{
  storagePath: string;
  downloadUrl: string;
  fileName: string;
  fileSize: number;
  r2Key: string;
  mimeType: string;
  storageProvider: 'r2';
}> {
  if (!auth?.currentUser) {
    throw new Error('Administrator authentication required for R2 PDF upload.');
  }

  const token = await auth.currentUser.getIdToken();
  const workerBase = (R2_WORKER_URL || DEFAULT_R2_WORKER_URL).replace(/\/+$/, '');
  const sanitizedName = sanitizeSafeFilename(file.name);
  const formatInfo = getFileFormatInfo(file.name);
  const uploadUrl = `${workerBase}/materials/${encodeURIComponent(materialId)}/pdf?filename=${encodeURIComponent(sanitizedName)}`;

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl, true);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('Content-Type', file.type || formatInfo.mimeType);
    xhr.setRequestHeader('X-Filename', encodeURIComponent(sanitizedName));

    if (xhr.upload && typeof onProgress === 'function') {
      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable) {
          const percent = Math.min(99, Math.round((evt.loaded / evt.total) * 100));
          onProgress(percent, evt.loaded, evt.total);
        }
      };
    }

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const res = JSON.parse(xhr.responseText);
          onProgress?.(100, file.size, file.size);
          resolve({
            storagePath: res.storagePath || `r2://${res.r2Key}`,
            downloadUrl: res.downloadUrl,
            fileName: res.fileName || file.name,
            fileSize: res.fileSize || file.size,
            r2Key: res.r2Key,
            mimeType: res.mimeType || file.type || formatInfo.mimeType,
            storageProvider: 'r2',
          });
        } catch (parseErr) {
          reject(new Error(`Failed to parse R2 upload response: ${parseErr}`));
        }
      } else {
        let errorMsg = `R2 upload failed with status ${xhr.status}`;
        try {
          const res = JSON.parse(xhr.responseText);
          if (res.error) errorMsg = res.error;
        } catch {
          // ignore
        }
        reject(new Error(errorMsg));
      }
    };

    xhr.onerror = () => {
      reject(new Error('Network error occurred during R2 PDF upload.'));
    };

    xhr.ontimeout = () => {
      reject(new Error('R2 PDF upload timed out.'));
    };

    xhr.timeout = 300000; // 5 minutes for large files up to 50 MB
    xhr.send(file);
  });
}

/**
 * Delete a PDF object from Cloudflare R2
 */
export async function deletePdfFromR2(materialId: string, r2Key?: string): Promise<boolean> {
  if (!auth?.currentUser) {
    console.warn('Cannot delete R2 PDF: No authenticated administrator.');
    return false;
  }
  try {
    const token = await auth.currentUser.getIdToken();
    const workerBase = (R2_WORKER_URL || DEFAULT_R2_WORKER_URL).replace(/\/+$/, '');
    const deleteUrl = `${workerBase}/materials/${encodeURIComponent(materialId)}/pdf${r2Key ? `?key=${encodeURIComponent(r2Key)}` : ''}`;
    const res = await fetch(deleteUrl, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    return res.ok;
  } catch (err) {
    console.warn(`Notice deleting R2 PDF for material ${materialId}:`, err);
    return false;
  }
}

export interface UploadPdfResult {
  storagePath: string;
  downloadUrl: string;
  fileName: string;
  fileSize: number;
  mimeType?: string;
  blobId?: string;
  storageProvider?: 'firebase' | 'r2';
  r2Key?: string;
  r2Url?: string;
}

/**
 * Upload material file with Cloudflare R2 preference and Realtime Database fallback.
 * Authenticated admins upload directly to R2; unauthenticated or fallback uploads use RTDB Base64.
 * Supports all academic formats: PDF, DOC, DOCX, TXT, RTF, PPT, PPTX, XLS, XLSX, CSV, JPG, PNG, WEBP, ZIP.
 */
export async function uploadPdfFile(
  file: File,
  _subjectId: string,
  materialId: string,
  onProgress?: (percent: number, bytesTransferred: number, totalBytes: number) => void,
  isPublished: boolean = true
): Promise<UploadPdfResult> {
  // 1. Comprehensive multi-format file validation & signature checking
  const validation = await validateClientFile(file, MAX_R2_PDF_SIZE_BYTES);
  if (!validation.valid) {
    throw new Error(validation.error || 'The selected file is not a supported or valid document format.');
  }
  const formatInfo = validation.formatInfo || getFileFormatInfo(file.name);

  // 2. Try Cloudflare R2 Upload first if admin is authenticated
  if (auth?.currentUser && (R2_WORKER_URL || DEFAULT_R2_WORKER_URL)) {
    if (file.size <= MAX_R2_PDF_SIZE_BYTES) {
      try {
        const r2Result = await uploadPdfToR2(file, materialId, onProgress);
        healthMonitorService.recordPdfOperation('UPLOAD', true, {
          materialId,
          fileName: file.name,
        });
        return {
          storagePath: r2Result.storagePath,
          downloadUrl: r2Result.downloadUrl,
          fileName: r2Result.fileName,
          fileSize: r2Result.fileSize,
          mimeType: r2Result.mimeType || formatInfo.mimeType,
          storageProvider: 'r2',
          r2Key: r2Result.r2Key,
          r2Url: r2Result.downloadUrl,
        };
      } catch (r2Err) {
        console.warn('R2 upload notice: Falling back to Firebase RTDB storage.', r2Err);
        if (file.size > MAX_RTDB_PDF_SIZE_BYTES) {
          const r2Msg = r2Err instanceof Error ? r2Err.message : String(r2Err);
          throw new Error(
            `Cloudflare R2 upload error: ${r2Msg}. Files larger than 6 MB cannot be stored in Realtime Database. Please retry your upload.`
          );
        }
      }
    } else {
      throw new Error(
        'Maximum file size allowed is 50 MB.'
      );
    }
  }

  // 3. Strict file size validation for Realtime Database storage (6 MB max)
  if (!database) {
    throw new Error('Firebase Realtime Database is not initialized.');
  }

  if (file.size > MAX_RTDB_PDF_SIZE_BYTES) {
    const sizeMB = (file.size / (1024 * 1024)).toFixed(2);
    throw new Error(
      `File size (${sizeMB} MB) exceeds maximum allowed limit of 6 MB for Realtime Database storage. (Base64 encoding expands file size by ~33%, requiring raw size <= 6 MB to fit safely within RTDB's 10 MB node threshold).`
    );
  }

  // 4. Asynchronous Base64 conversion off the main thread for RTDB fallback
  onProgress?.(10, Math.round(file.size * 0.1), file.size);
  const base64Data = await fileToBase64Async(file, onProgress);
  onProgress?.(50, Math.round(file.size * 0.5), file.size);

  const timestamp = Date.now();
  const sanitizedName = sanitizeSafeFilename(file.name);
  const blobId = `blob_${materialId}_${timestamp}`;
  const storagePath = `rtdb://file_blobs/${blobId}`;
  const downloadUrl = `rtdb://${blobId}`;

  const blobRecord: FileBlobRecord = {
    blob_id: blobId,
    material_id: materialId,
    file_name: sanitizedName,
    file_size_bytes: file.size,
    mime_type: file.type || formatInfo.mimeType,
    data_base64: base64Data,
    published: isPublished,
    created_at: timestamp,
  };

  onProgress?.(70, Math.round(file.size * 0.7), file.size);

  // 5. Save blob to RTDB /file_blobs/{blobId} with a 45-second timeout guard
  const writePromise = set(ref(database, `file_blobs/${blobId}`), blobRecord);
  const timeoutPromise = new Promise<never>((_, reject) =>
    setTimeout(
      () =>
        reject(
          new Error(
            'Upload timed out after 45 seconds. Please ensure database.rules.json is published in Firebase Console -> Realtime Database -> Rules.'
          )
        ),
      45000
    )
  );

  try {
    await Promise.race([writePromise, timeoutPromise]);
    onProgress?.(100, file.size, file.size);

    healthMonitorService.recordPdfOperation('UPLOAD', true, {
      materialId,
      fileName: file.name,
    });

    return {
      storagePath,
      downloadUrl,
      fileName: file.name,
      fileSize: file.size,
      mimeType: file.type || formatInfo.mimeType,
      blobId,
      storageProvider: 'firebase',
    };
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    healthMonitorService.recordPdfOperation('UPLOAD', false, {
      materialId,
      fileName: file.name,
      error: errorMsg,
    });
    throw err;
  }
}

export const uploadMaterialFile = uploadPdfFile;
export const uploadMaterialToR2 = uploadPdfToR2;

/**
 * Check if a blob ID is referenced by any other material in RTDB
 */
export async function isBlobReferencedByOthers(
  blobId: string,
  excludeMaterialId: string
): Promise<boolean> {
  if (!database || !blobId) return false;
  try {
    const snapshot = await get(ref(database, 'materials'));
    if (snapshot.exists()) {
      const data = snapshot.val() as Record<string, StudyMaterial>;
      for (const [id, item] of Object.entries(data)) {
        if (
          id !== excludeMaterialId &&
          (item.blobId === blobId || item.storagePath === `rtdb://file_blobs/${blobId}`)
        ) {
          return true;
        }
      }
    }
  } catch (err) {
    console.warn('Notice checking blob references:', err);
  }
  return false;
}

/**
 * Save new study material with metadata in /materials and /publicMaterials.
 * If saving metadata fails, cleans up the uploaded blob or R2 object to avoid orphans.
 */
export async function createMaterial(
  data: Omit<StudyMaterial, 'createdAt' | 'updatedAt'>
): Promise<void> {
  if (!database) throw new Error('Database not initialized');

  const now = Date.now();
  const fullData: Record<string, unknown> = {
    ...data,
    createdAt: now,
    updatedAt: now,
  };

  // Strip undefined keys so Firebase RTDB set/update never throws
  const cleanData: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fullData)) {
    if (value !== undefined) {
      cleanData[key] = value;
    }
  }

  const updates: Record<string, unknown> = {};
  updates[`materials/${data.id}`] = cleanData;

  if (data.published) {
    updates[`publicMaterials/${data.id}`] = cleanData;
  }

  try {
    await update(ref(database), updates);
    cacheService.clearAll();
  } catch (dbError) {
    console.error('Metadata creation failed. Performing orphan cleanup...', dbError);
    if (data.storageProvider === 'r2' && data.r2Key) {
      try {
        await deletePdfFromR2(data.id, data.r2Key);
      } catch {
        // Ignore
      }
    }
    if (data.blobId) {
      try {
        await remove(ref(database, `file_blobs/${data.blobId}`));
      } catch {
        // Ignore
      }
    }
    throw dbError;
  }
}

/**
 * Update material metadata and maintain public/private partition consistency.
 * Uses a single multi-path update so changes to /materials, /publicMaterials, and
 * the blob's published state are atomic.
 */
export async function updateMaterial(
  id: string,
  updatedData: Partial<StudyMaterial>,
  existingMaterial: StudyMaterial
): Promise<void> {
  if (!database) throw new Error('Database not initialized');

  const now = Date.now();
  const merged: Record<string, unknown> = {
    ...existingMaterial,
    ...updatedData,
    updatedAt: now,
  };

  // Strip undefined keys
  const cleanData: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined) {
      cleanData[key] = value;
    }
  }

  const updates: Record<string, unknown> = {};
  updates[`materials/${id}`] = cleanData;

  const isPublished = Boolean(cleanData.published);
  if (isPublished) {
    updates[`publicMaterials/${id}`] = cleanData;
  } else {
    updates[`publicMaterials/${id}`] = null;
  }

  // Synchronize published state to the file blob record if present so security rules stay consistent
  const blobId = (cleanData.blobId as string) || existingMaterial.blobId;
  if (blobId && isPublished !== existingMaterial.published) {
    updates[`file_blobs/${blobId}/published`] = isPublished;
  }

  await update(ref(database), updates);
  cacheService.clearAll();
  if (blobId && !isPublished) {
    revokeBlobUrl(blobId);
  }
  if (existingMaterial.r2Key && !isPublished) {
    revokeBlobUrl(existingMaterial.r2Key);
  }
}

/**
 * Replace material PDF safely:
 * 1. Fetches current material from RTDB to ensure fresh metadata.
 * 2. Uploads replacement PDF (R2 or RTDB fallback).
 * 3. Verifies replacement accessibility and signature.
 * 4. Atomically updates database metadata in /materials, /publicMaterials, and published flags.
 * 5. Invalidates caches (sessionStorage and in-memory Blob URL cache).
 * 6. Deletes old R2 file or RTDB blob only after replacement is confirmed accessible.
 * 7. Rolls back new upload if metadata update fails.
 */
export async function replaceMaterialPdf(
  material: StudyMaterial,
  newFile: File,
  additionalMetadataOrProgress?:
    | Partial<StudyMaterial>
    | ((percent: number, bytesTransferred: number, totalBytes: number) => void),
  onProgress?: (percent: number, bytesTransferred: number, totalBytes: number) => void
): Promise<{
  fileName: string;
  downloadUrl: string;
  blobId?: string;
  storageProvider?: 'firebase' | 'r2';
  r2Key?: string;
}> {
  if (!database) throw new Error('Database not initialized');

  let additionalMetadataUpdates: Partial<StudyMaterial> | undefined;
  let progressCb = onProgress;

  if (typeof additionalMetadataOrProgress === 'function') {
    progressCb = additionalMetadataOrProgress;
    additionalMetadataUpdates = undefined;
  } else if (additionalMetadataOrProgress) {
    additionalMetadataUpdates = additionalMetadataOrProgress;
  }

  // 1. Fetch current material from RTDB to ensure fresh metadata
  let currentMaterial = material;
  try {
    const currentSnap = await get(ref(database, `materials/${material.id}`));
    if (currentSnap.exists()) {
      currentMaterial = { ...currentMaterial, ...currentSnap.val() };
    }
  } catch (fetchErr) {
    console.warn('Could not read existing material record before replacement:', fetchErr);
  }

  const oldBlobId = extractBlobId(currentMaterial) || extractBlobId(material);
  const oldR2Key = currentMaterial.r2Key;
  const isPublished =
    additionalMetadataUpdates?.published !== undefined
      ? additionalMetadataUpdates.published
      : (currentMaterial.published ?? material.published ?? true);

  // 2. Upload replacement PDF
  const uploadResult = await uploadPdfFile(
    newFile,
    additionalMetadataUpdates?.subjectId || currentMaterial.subjectId || material.subjectId,
    material.id,
    progressCb,
    isPublished
  );

  try {
    // 3. Verify upload integrity
    if (uploadResult.storageProvider === 'r2') {
      if (!uploadResult.r2Key) {
        throw new Error('Verification failed: Replacement R2 upload did not return an object key.');
      }
    } else if (uploadResult.blobId) {
      const verifyBlobSnap = await get(ref(database, `file_blobs/${uploadResult.blobId}`));
      if (!verifyBlobSnap.exists()) {
        throw new Error('Verification failed: Replacement PDF blob could not be confirmed in database.');
      }
      const verifiedBlob = verifyBlobSnap.val() as FileBlobRecord;
      if (!verifiedBlob || !verifiedBlob.data_base64 || verifiedBlob.data_base64.length < 10) {
        throw new Error('Verification failed: Replacement PDF blob has empty or corrupted data.');
      }
      try {
        const decodedHeaderBytes = decodeBase64ToUint8Array(verifiedBlob.data_base64.slice(0, 64));
        const ext = getFileExtension(uploadResult.fileName);
        const check = validateMagicBytes(decodedHeaderBytes.buffer, ext);
        if (!check.isValid) {
          throw new Error(check.error || `Verification failed: Decoded data does not match .${ext} signature.`);
        }
      } catch (decodeErr) {
        throw new Error(`Verification failed: Decoded replacement data is not valid Base64 file: ${decodeErr}`);
      }
    }

    // 4. Atomically update material metadata in /materials, /publicMaterials, and blob published flag
    const now = Date.now();
    const merged: Record<string, unknown> = {
      ...currentMaterial,
      ...additionalMetadataUpdates,
      fileName: uploadResult.fileName,
      mimeType: uploadResult.mimeType,
      storagePath: uploadResult.storagePath,
      downloadUrl: uploadResult.downloadUrl,
      fileSize: uploadResult.fileSize,
      storageProvider: uploadResult.storageProvider || 'firebase',
      r2Key: uploadResult.r2Key,
      r2Url: uploadResult.r2Url,
      published: isPublished,
      updatedAt: now,
    };

    if (uploadResult.blobId) {
      merged.blobId = uploadResult.blobId;
    }

    // Strip undefined keys
    const cleanData: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(merged)) {
      if (value !== undefined) {
        cleanData[key] = value;
      }
    }

    const updates: Record<string, unknown> = {};
    updates[`materials/${material.id}`] = cleanData;
    if (isPublished) {
      updates[`publicMaterials/${material.id}`] = cleanData;
    } else {
      updates[`publicMaterials/${material.id}`] = null;
    }
    if (uploadResult.blobId) {
      updates[`file_blobs/${uploadResult.blobId}/published`] = isPublished;
    }

    await update(ref(database), updates);

    // 5. Confirm the metadata in RTDB was updated
    const checkMetaSnap = await get(ref(database, `materials/${material.id}`));
    if (!checkMetaSnap.exists()) {
      throw new Error('Verification failed: Material metadata was not found after update.');
    }

    // 6. Invalidate caches (sessionStorage and in-memory Blob URL cache)
    cacheService.clearAll();
    if (oldBlobId) {
      revokeBlobUrl(oldBlobId);
    }
    if (oldR2Key) {
      revokeBlobUrl(oldR2Key);
    }
    if (uploadResult.blobId) {
      revokeBlobUrl(uploadResult.blobId);
    }
    if (uploadResult.r2Key) {
      revokeBlobUrl(uploadResult.r2Key);
    }

    // 7. Remove old file only after replacement is confirmed accessible
    if (oldR2Key && oldR2Key !== uploadResult.r2Key) {
      await deletePdfFromR2(material.id, oldR2Key).catch((delErr) =>
        console.warn(`Old R2 object removal notice for ${oldR2Key}:`, delErr)
      );
    }
    if (oldBlobId && oldBlobId !== uploadResult.blobId) {
      const isShared = await isBlobReferencedByOthers(oldBlobId, material.id);
      if (!isShared) {
        await remove(ref(database, `file_blobs/${oldBlobId}`)).catch((delErr: unknown) =>
          console.warn(`Old blob removal notice for ${oldBlobId}:`, delErr)
        );
      }
    }

    return {
      fileName: uploadResult.fileName,
      downloadUrl: uploadResult.downloadUrl,
      blobId: uploadResult.blobId,
      storageProvider: uploadResult.storageProvider,
      r2Key: uploadResult.r2Key,
    };
  } catch (err) {
    // Rollback: if updating metadata or verification failed, clean up the new uploaded file
    try {
      if (uploadResult.storageProvider === 'r2' && uploadResult.r2Key) {
        await deletePdfFromR2(material.id, uploadResult.r2Key);
      }
      if (uploadResult.blobId) {
        await remove(ref(database, `file_blobs/${uploadResult.blobId}`));
      }
    } catch {
      // Ignore rollback cleanup error
    }
    throw err;
  }
}

/**
 * Delete material: removes database metadata and associated R2 object or RTDB file blob safely
 */
export async function deleteMaterial(material: StudyMaterial): Promise<void> {
  if (!database) throw new Error('Database not initialized');

  const updates: Record<string, unknown> = {};
  updates[`materials/${material.id}`] = null;
  updates[`publicMaterials/${material.id}`] = null;

  // 1. Remove database entries from materials & publicMaterials
  await update(ref(database), updates);
  cacheService.clearAll();

  // 2. Invalidate cached blob URL
  if (material.blobId) {
    revokeBlobUrl(material.blobId);
  }
  if (material.r2Key) {
    revokeBlobUrl(material.r2Key);
  }

  // 3. Delete from Cloudflare R2 if applicable
  if (isR2Material(material)) {
    const r2Key =
      material.r2Key ||
      (material.storagePath?.startsWith('r2://')
        ? material.storagePath.replace('r2://', '')
        : undefined);
    try {
      await deletePdfFromR2(material.id, r2Key);
    } catch (r2DelErr) {
      console.warn(`R2 deletion notice for ${material.id}:`, r2DelErr);
    }
  }

  // 4. Remove blob from /file_blobs if present and not shared
  if (material.blobId) {
    const isShared = await isBlobReferencedByOthers(material.blobId, material.id);
    if (!isShared) {
      try {
        await remove(ref(database, `file_blobs/${material.blobId}`));
      } catch (blobDelErr) {
        console.warn(`Blob deletion notice for ${material.blobId}:`, blobDelErr);
      }
    }
  }
}

/**
 * Maintenance Mode Management
 * Always defaults to false for public availability.
 */
export async function getMaintenanceMode(): Promise<boolean> {
  if (!database) {
    return false;
  }
  try {
    const snapshot = await get(ref(database, 'settings/maintenanceMode'));
    if (snapshot.exists()) {
      return Boolean(snapshot.val());
    }
  } catch (err) {
    console.warn('Notice checking maintenance mode from RTDB:', err);
  }
  return false;
}

export async function setMaintenanceMode(enabled: boolean): Promise<void> {
  if (database) {
    await set(ref(database, 'settings/maintenanceMode'), enabled);
  }
  cacheService.clearAll();
}

export function subscribeToMaintenanceMode(callback: (isMaintenance: boolean) => void): () => void {
  if (!isFirebaseConfigured || !database) {
    callback(false);
    return () => {};
  }
  const settingRef = ref(database, 'settings/maintenanceMode');
  return onValue(
    settingRef,
    (snapshot: RtdbSnapshot) => {
      const isMaint = snapshot.exists() ? Boolean(snapshot.val()) : false;
      callback(isMaint);
    },
    (err: Error) => {
      console.warn('Maintenance mode listener notice:', err);
      callback(false);
    }
  );
}

/**
 * Toggle published state
 */
export async function togglePublishMaterial(material: StudyMaterial): Promise<boolean> {
  const newStatus = !material.published;
  await updateMaterial(material.id, { published: newStatus }, material);
  return newStatus;
}

/**
 * Calculate actual statistics from Realtime Database
 */
export async function getDashboardStats(): Promise<DashboardStats> {
  const materials = await getAllMaterialsAdmin();
  const subjects = await getAllSubjectsAdmin();

  const categoryCounts: Record<AcademicCategory, number> = {
    notes: 0,
    assignments: 0,
    experiments: 0,
    pyq: 0,
    'question-banks': 0,
    syllabus: 0,
    reference: 0,
  };

  let publishedCount = 0;
  let unpublishedCount = 0;

  materials.forEach((m) => {
    if (m.published) {
      publishedCount++;
    } else {
      unpublishedCount++;
    }

    if (m.category && categoryCounts[m.category] !== undefined) {
      categoryCounts[m.category]++;
    }
  });

  return {
    totalMaterials: materials.length,
    publishedCount,
    unpublishedCount,
    totalSubjects: subjects.length,
    categoryCounts,
  };
}

/**
 * Seed the exact nine official CSE Semester 5 subjects without purging other semesters
 */
export async function seedStandardCseSem5Subjects(): Promise<void> {
  if (!database) {
    cacheService.clearAll();
    return;
  }

  // Ensure default Semester 5 exists
  try {
    const sem5Ref = ref(database, 'semesters/sem_5');
    const sem5Snap = await get(sem5Ref);
    if (!sem5Snap.exists()) {
      await set(sem5Ref, {
        number: 5,
        name: 'Semester 5',
        description: 'Computer Science and Engineering Semester 5 curriculum',
        active: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
  } catch (err) {
    console.warn('Notice ensuring Semester 5 during seed:', err);
  }

  // Ensure official Semester 5 subjects exist
  for (const s of OFFICIAL_CSE_SEM_5_SUBJECTS) {
    await saveSubject(
      {
        ...s,
        semesterId: 'sem_5',
        semesterNumber: 5,
      },
      false
    );
  }

  cacheService.clearAll();
}

/**
 * Seed the official CSE Semester 6 subjects (core, labs, project, individual PEC-II/PEC-III,
 * MDM-IV baskets, and audit courses) without altering other semesters or overwriting existing entries.
 */
export async function seedStandardCseSem6Subjects(): Promise<{ added: number; skipped: number }> {
  if (!database) {
    cacheService.clearAll();
    return { added: 0, skipped: OFFICIAL_CSE_SEM_6_SUBJECTS.length };
  }

  // Ensure Semester 6 exists
  try {
    const sem6Ref = ref(database, 'semesters/sem_6');
    const sem6Snap = await get(sem6Ref);
    if (!sem6Snap.exists()) {
      await set(sem6Ref, {
        number: 6,
        name: 'Semester 6',
        description: 'Third Year Semester 6 curriculum',
        active: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
  } catch (err) {
    console.warn('Notice ensuring Semester 6 during seed:', err);
  }

  // Read existing subjects once to avoid overwriting edits or duplicating Sem 6 codes
  const existingIds = new Set<string>();
  const existingSem6Codes = new Set<string>();
  try {
    const subjectsSnap = await get(ref(database, 'subjects'));
    if (subjectsSnap.exists()) {
      const data = subjectsSnap.val();
      for (const id of Object.keys(data)) {
        existingIds.add(id);
        const rec = data[id];
        const isSem6 = rec?.semesterId === 'sem_6' || rec?.semesterNumber === 6;
        if (isSem6 && rec?.code) {
          existingSem6Codes.add(String(rec.code).trim().toUpperCase());
        }
      }
    }
  } catch (err) {
    console.warn('Notice reading existing subjects during Sem 6 seed:', err);
  }

  let added = 0;
  let skipped = 0;

  for (const s of OFFICIAL_CSE_SEM_6_SUBJECTS) {
    const normalizedCode = s.code.trim().toUpperCase();
    if (existingIds.has(s.id) || existingSem6Codes.has(normalizedCode)) {
      skipped++;
      continue;
    }

    await saveSubject(
      {
        ...s,
        semesterId: 'sem_6',
        semesterNumber: 6,
      },
      false
    );
    added++;
  }

  cacheService.clearAll();
  return { added, skipped };
}

// ==========================================
// REAL-TIME SUBSCRIPTIONS
// ==========================================

function getSanitizedDefaultSubjects(): Subject[] {
  const now = Date.now();
  return sanitizeSubjects(
    OFFICIAL_CSE_SUBJECTS.map((s) => ({
      ...s,
      semesterId: s.semesterId || 'sem_5',
      semesterNumber: s.semesterNumber ?? 5,
      createdAt: now,
      updatedAt: now,
    }))
  ).sort((a, b) => a.code.localeCompare(b.code));
}

export type Unsubscribe = () => void;

// ==========================================
// REAL-TIME SUBSCRIPTION MULTIPLEXERS
// ==========================================

interface SharedSubscriptionState<T> {
  subscribers: Set<(data: T) => void>;
  latestData: T | null;
  cleanup: (() => void) | null;
}

const sharedSemestersState: SharedSubscriptionState<Semester[]> = {
  subscribers: new Set(),
  latestData: null,
  cleanup: null,
};

const sharedSubjectsState: SharedSubscriptionState<Subject[]> = {
  subscribers: new Set(),
  latestData: null,
  cleanup: null,
};

const sharedMaterialsLimitMap = new Map<number, SharedSubscriptionState<StudyMaterial[]>>();

/**
 * Real-time subscription to active public semesters (Multiplexed single-listener with ref counting)
 */
export function subscribeToPublicSemesters(
  callback: (semesters: Semester[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const cacheKey = 'public_semesters';

  const getMergedActive = (cloudList: Semester[] = []) => {
    const deletedIds = getDeletedSemesterIds();
    const map = new Map<string, Semester>();
    for (const s of DEFAULT_INITIAL_SEMESTERS) {
      if (!deletedIds.has(s.id)) map.set(s.id, s);
    }
    for (const s of getLocalSemesters()) {
      if (!deletedIds.has(s.id)) map.set(s.id, s);
    }
    for (const s of cloudList) {
      if (!deletedIds.has(s.id)) map.set(s.id, s);
    }
    return Array.from(map.values())
      .filter((s) => s.active !== false)
      .sort((a, b) => a.number - b.number);
  };

  // 1. Immediate Delivery from memory / cache
  if (sharedSemestersState.latestData && sharedSemestersState.latestData.length > 0) {
    try {
      callback(sharedSemestersState.latestData);
    } catch {}
  } else {
    const cached = cacheService.get<Semester[]>(cacheKey);
    if (cached && cached.length > 0) {
      try {
        callback(cached);
      } catch {}
    } else {
      callback(getMergedActive());
    }
  }

  // 2. Register subscriber
  sharedSemestersState.subscribers.add(callback);

  // 3. Setup single shared underlying RTDB listener if not already active
  if (!sharedSemestersState.cleanup) {
    let cloudList: Semester[] = [];

    const broadcast = () => {
      const activeSemesters = getMergedActive(cloudList);
      sharedSemestersState.latestData = activeSemesters;
      cacheService.set(cacheKey, activeSemesters, 180_000);
      for (const sub of sharedSemestersState.subscribers) {
        try {
          sub(activeSemesters);
        } catch (e) {
          console.warn('Error in public semesters subscriber callback:', e);
        }
      }
    };

    const handleLocalChange = () => {
      broadcast();
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('cn_semesters_changed', handleLocalChange);
    }

    let unsubDb: (() => void) | null = null;
    if (isFirebaseConfigured && database) {
      const semestersRef = ref(database, 'semesters');
      unsubDb = onValue(
        semestersRef,
        (snapshot: RtdbSnapshot) => {
          let list: Semester[] = [];
          if (snapshot.exists()) {
            const data = snapshot.val();
            list = Object.keys(data).map((id) => ({
              ...data[id],
              id,
              number: Number(data[id].number) || 5,
            }));
          }
          cloudList = list;
          broadcast();
        },
        (error: Error) => {
          console.warn('Realtime public semesters listener warning:', error);
          if (onError) onError(error);
          broadcast();
        }
      );
    }

    sharedSemestersState.cleanup = () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('cn_semesters_changed', handleLocalChange);
      }
      if (unsubDb) unsubDb();
    };
  }

  // 4. Return reference-counted unsubscribe
  return () => {
    sharedSemestersState.subscribers.delete(callback);
    if (sharedSemestersState.subscribers.size === 0 && sharedSemestersState.cleanup) {
      sharedSemestersState.cleanup();
      sharedSemestersState.cleanup = null;
    }
  };
}

/**
 * Real-time subscription to all semesters for admin dashboard
 */
export function subscribeToSemestersAdmin(
  callback: (semesters: Semester[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  let isSubscribed = true;

  const getMergedAll = (cloudList: Semester[] = []) => {
    const deletedIds = getDeletedSemesterIds();
    const map = new Map<string, Semester>();
    for (const s of DEFAULT_INITIAL_SEMESTERS) {
      if (!deletedIds.has(s.id)) map.set(s.id, s);
    }
    for (const s of getLocalSemesters()) {
      if (!deletedIds.has(s.id)) map.set(s.id, s);
    }
    for (const s of cloudList) {
      if (!deletedIds.has(s.id)) map.set(s.id, s);
    }
    return Array.from(map.values()).sort((a, b) => a.number - b.number);
  };

  callback(getMergedAll());

  const handleLocalChange = () => {
    if (!isSubscribed) return;
    callback(getMergedAll());
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('cn_semesters_changed', handleLocalChange);
  }

  if (!database) {
    return () => {
      isSubscribed = false;
      if (typeof window !== 'undefined') {
        window.removeEventListener('cn_semesters_changed', handleLocalChange);
      }
    };
  }

  const semestersRef = ref(database, 'semesters');
  const unsubscribe = onValue(
    semestersRef,
    (snapshot: RtdbSnapshot) => {
      if (!isSubscribed) return;
      let list: Semester[] = [];
      if (snapshot.exists()) {
        const data = snapshot.val();
        list = Object.keys(data).map((id) => ({
          ...data[id],
          id,
          number: Number(data[id].number) || 5,
        }));
      }
      callback(getMergedAll(list));
    },
    (error: Error) => {
      if (!isSubscribed) return;
      console.warn('Realtime admin semesters listener warning:', error);
      if (onError) onError(error);
      callback(getMergedAll());
    }
  );

  return () => {
    isSubscribed = false;
    if (typeof window !== 'undefined') {
      window.removeEventListener('cn_semesters_changed', handleLocalChange);
    }
    unsubscribe();
  };
}

/**
 * Subscribe in real time to active public subjects (Multiplexed single-listener with ref counting)
 */
export function subscribeToPublicSubjects(
  callback: (subjects: Subject[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const cacheKey = 'public_subjects';

  // 1. Immediate Delivery from memory / cache
  if (sharedSubjectsState.latestData && sharedSubjectsState.latestData.length > 0) {
    try {
      callback(sharedSubjectsState.latestData);
    } catch {}
  } else {
    const cached = cacheService.get<Subject[]>(cacheKey);
    if (cached && cached.length > 0) {
      try {
        callback(cached);
      } catch {}
    } else {
      callback(getSanitizedDefaultSubjects());
    }
  }

  // 2. Register subscriber
  sharedSubjectsState.subscribers.add(callback);

  // 3. Setup single shared underlying listener if not already active
  if (!sharedSubjectsState.cleanup) {
    let currentRawSubjects: Subject[] = getSanitizedDefaultSubjects();
    let currentActiveSemesters: Semester[] = DEFAULT_INITIAL_SEMESTERS.filter((s) => s.active !== false);

    const emit = () => {
      const sanitized = sanitizeSubjects(currentRawSubjects)
        .filter((s) => s.active !== false && isSubjectSemesterActive(s, currentActiveSemesters))
        .sort((a, b) => a.code.localeCompare(b.code));

      sharedSubjectsState.latestData = sanitized;
      cacheService.set(cacheKey, sanitized, 180_000);
      for (const sub of sharedSubjectsState.subscribers) {
        try {
          sub(sanitized);
        } catch (e) {
          console.warn('Error in public subjects subscriber callback:', e);
        }
      }
    };

    // Shared subscription to active semesters so semester status toggles trigger immediate re-filtering
    const unsubSemesters = subscribeToPublicSemesters((activeSems) => {
      currentActiveSemesters = activeSems;
      emit();
    });

    let unsubSubjects: (() => void) | null = null;
    if (isFirebaseConfigured && database) {
      const subjectsRef = ref(database, 'subjects');
      unsubSubjects = onValue(
        subjectsRef,
        (snapshot: RtdbSnapshot) => {
          let list: Subject[] = [];
          if (snapshot.exists()) {
            const data = snapshot.val();
            list = Object.keys(data).map((id) => ({
              ...data[id],
              id,
              semesterId: data[id].semesterId || 'sem_5',
              semesterNumber: typeof data[id].semesterNumber === 'number' ? data[id].semesterNumber : 5,
            }));
          }
          if (list.length === 0) {
            list = getSanitizedDefaultSubjects();
          }
          currentRawSubjects = list;
          emit();
        },
        (error: Error) => {
          console.warn('Realtime public subjects listener warning:', error);
          if (onError) onError(error);
          emit();
        }
      );
    } else {
      emit();
    }

    sharedSubjectsState.cleanup = () => {
      unsubSemesters();
      if (unsubSubjects) unsubSubjects();
    };
  }

  // 4. Return reference-counted unsubscribe
  return () => {
    sharedSubjectsState.subscribers.delete(callback);
    if (sharedSubjectsState.subscribers.size === 0 && sharedSubjectsState.cleanup) {
      sharedSubjectsState.cleanup();
      sharedSubjectsState.cleanup = null;
    }
  };
}

/**
 * Seed or sync all standard initial materials
 */
export async function seedInitialDemoMaterials(): Promise<{ added: number }> {
  if (!database) {
    cacheService.clearAll();
    return { added: 0 };
  }

  const updates: Record<string, unknown> = {};
  let count = 0;

  const demo = await loadDemoMaterials();
  for (const m of demo) {
    updates[`materials/${m.id}`] = m;
    if (m.published) {
      updates[`publicMaterials/${m.id}`] = m;
    }
    count++;
  }

  await update(ref(database), updates);
  cacheService.clearAll();
  return { added: count };
}

/**
 * Subscribe in real time to published public materials (Multiplexed single-listener with ref counting)
 */
export function subscribeToPublicMaterials(
  callback: (materials: StudyMaterial[]) => void,
  limit = 100,
  onError?: (err: Error) => void
): Unsubscribe {
  const cacheKey = `public_materials_limit_${limit}`;

  let state = sharedMaterialsLimitMap.get(limit);
  if (!state) {
    state = {
      subscribers: new Set(),
      latestData: null,
      cleanup: null,
    };
    sharedMaterialsLimitMap.set(limit, state);
  }

  // 1. Immediate Delivery from memory / cache
  if (state.latestData && state.latestData.length > 0) {
    try {
      callback(state.latestData);
    } catch {}
  } else {
    const cached =
      cacheService.get<StudyMaterial[]>('public_materials') ||
      cacheService.get<StudyMaterial[]>(cacheKey) ||
      cacheService.get<StudyMaterial[]>('public_materials_limit_150') ||
      cacheService.get<StudyMaterial[]>('public_materials_limit_100');
    if (cached && cached.length > 0) {
      try {
        callback(cached.slice(0, limit));
      } catch {}
    }
  }

  // 2. Register subscriber
  state.subscribers.add(callback);

  // 3. Setup single shared underlying listener per limit
  if (!state.cleanup) {
    const currentState = state;
    if (!isFirebaseConfigured || !database) {
      loadDemoMaterials().then((demo) => {
        const filtered = demo.filter((m) => m.published === true).slice(0, limit);
        currentState.latestData = filtered;
        indexMaterialsInCache(filtered);
        for (const sub of currentState.subscribers) {
          try {
            sub(filtered);
          } catch {}
        }
      });
      currentState.cleanup = () => {};
    } else {
      const pubRef = ref(database, 'publicMaterials');
      const q = query(pubRef, orderByChild('createdAt'), limitToLast(limit));

      const unsubDb = onValue(
        q,
        (snapshot: RtdbSnapshot) => {
          let materials: StudyMaterial[] = [];
          if (snapshot.exists()) {
            const data = snapshot.val();
            materials = Object.keys(data)
              .map((id) => ({
                ...data[id],
                id,
              }))
              .filter((m) => m.published === true);
            materials.sort(compareMaterialsAscending);
          }
          if (materials.length === 0) {
            loadDemoMaterials().then((demo) => {
              const filtered = demo.filter((m) => m.published === true).slice(0, limit);
              currentState.latestData = filtered;
              cacheService.set('public_materials', filtered, 120_000);
              cacheService.set(cacheKey, filtered, 120_000);
              indexMaterialsInCache(filtered);
              for (const sub of currentState.subscribers) {
                try {
                  sub(filtered);
                } catch {}
              }
            });
            return;
          }
          currentState.latestData = materials;
          cacheService.set('public_materials', materials, 120_000);
          cacheService.set(cacheKey, materials, 120_000);
          indexMaterialsInCache(materials);
          for (const sub of currentState.subscribers) {
            try {
              sub(materials);
            } catch (e) {
              console.warn('Error in public materials subscriber callback:', e);
            }
          }
        },
        (err: Error) => {
          console.warn('Public materials subscription warning:', err);
          if (onError) onError(err);
        }
      );

      currentState.cleanup = unsubDb;
    }
  }

  // 4. Return reference-counted unsubscribe
  return () => {
    state?.subscribers.delete(callback);
    if (state && state.subscribers.size === 0 && state.cleanup) {
      state.cleanup();
      state.cleanup = null;
    }
  };
}

/**
 * Subscribe in real time to published materials for a specific subject
 */
export function subscribeToSubjectMaterials(
  subjectId: string,
  callback: (materials: StudyMaterial[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const cacheKey = `public_materials_subject_${subjectId}`;
  let isSubscribed = true;

  // Stale-While-Revalidate: deliver cached subject materials immediately
  const cached =
    cacheService.get<StudyMaterial[]>(cacheKey) ||
    cacheService.get<StudyMaterial[]>(`subject_materials_${subjectId}`);
  if (cached && cached.length > 0) {
    try {
      callback(cached);
    } catch (e) {
      console.warn(`Error in subject materials cached callback (${subjectId}):`, e);
    }
  }

  if (!isFirebaseConfigured || !database) {
    if (!cached || cached.length === 0) {
      loadDemoMaterials().then((demo) => {
        const filtered = demo.filter((m) => m.subjectId === subjectId && m.published === true);
        if (isSubscribed) {
          indexMaterialsInCache(filtered);
          callback(filtered);
        }
      });
    }
    return () => {
      isSubscribed = false;
    };
  }

  const pubRef = ref(database, 'publicMaterials');
  const q = query(pubRef, orderByChild('subjectId'), equalTo(subjectId));

  const unsubscribe = onValue(
    q,
    (snapshot: RtdbSnapshot) => {
      if (!isSubscribed) return;
      let materials: StudyMaterial[] = [];
      if (snapshot.exists()) {
        const data = snapshot.val();
        materials = Object.keys(data)
          .map((id) => ({
            ...data[id],
            id,
          }))
          .filter((m) => m.published === true); // Strictly require published === true
        materials.sort(compareMaterialsAscending);
      }
      if (materials.length === 0) {
        loadDemoMaterials().then((demo) => {
          const filtered = demo.filter((m) => m.subjectId === subjectId && m.published === true);
          if (isSubscribed) {
            indexMaterialsInCache(filtered);
            callback(filtered);
          }
        });
        return;
      }
      cacheService.set(cacheKey, materials, 120_000);
      cacheService.set(`subject_materials_${subjectId}`, materials, 120_000);
      indexMaterialsInCache(materials);
      callback(materials);
    },
    (error: Error) => {
      if (!isSubscribed) return;
      console.warn(`Realtime subject materials warning (${subjectId}):`, error);
      if (onError) onError(error);
      if (!cached || cached.length === 0) {
        loadDemoMaterials().then((demo) => {
          const filtered = demo.filter((m) => m.subjectId === subjectId && m.published === true);
          if (isSubscribed) {
            indexMaterialsInCache(filtered);
            callback(filtered);
          }
        });
      }
    }
  );

  return () => {
    isSubscribed = false;
    unsubscribe();
  };
}

/**
 * Subscribe in real time to all materials for admin dashboard (drafts & published)
 */
export function subscribeToMaterialsAdmin(
  callback: (materials: StudyMaterial[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!database) {
    loadDemoMaterials().then((demo) => callback(demo));
    return () => {};
  }

  const materialsRef = ref(database, 'materials');
  return onValue(
    materialsRef,
    (snapshot: RtdbSnapshot) => {
      let list: StudyMaterial[] = [];
      if (snapshot.exists()) {
        const data = snapshot.val();
        list = Object.keys(data).map((id) => ({
          ...data[id],
          id,
        }));
        list.sort(compareMaterialsAscending);
      }
      if (list.length === 0) {
        loadDemoMaterials().then((demo) => callback(demo));
        return;
      }
      callback(list);
    },
    (error: Error) => {
      console.warn('Realtime admin materials listener warning:', error);
      if (onError) onError(error);
      loadDemoMaterials().then((demo) => callback(demo));
    }
  );
}

/**
 * Subscribe in real time to all subjects for admin dashboard
 */
export function subscribeToSubjectsAdmin(
  callback: (subjects: Subject[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!database) {
    callback(getSanitizedDefaultSubjects());
    return () => {};
  }

  const subjectsRef = ref(database, 'subjects');
  return onValue(
    subjectsRef,
    (snapshot: RtdbSnapshot) => {
      let list: Subject[] = [];
      if (snapshot.exists()) {
        const data = snapshot.val();
        list = Object.keys(data).map((id) => ({
          ...data[id],
          id,
          semesterId: data[id].semesterId || 'sem_5',
          semesterNumber: typeof data[id].semesterNumber === 'number' ? data[id].semesterNumber : 5,
        }));
      }
      if (list.length === 0) {
        list = getSanitizedDefaultSubjects();
      }
      const sanitized = sanitizeSubjects(list).sort((a, b) => a.code.localeCompare(b.code));
      callback(sanitized);
    },
    (error: Error) => {
      console.warn('Realtime admin subjects listener warning:', error);
      if (onError) onError(error);
      callback(getSanitizedDefaultSubjects());
    }
  );
}
