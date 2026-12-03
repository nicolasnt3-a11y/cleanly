/**
 * Détection des résidus d'une application après désinstallation.
 *
 * Sécurité :
 *  - Scanne uniquement les dossiers de données utilisateur (`AppData\Local`, `AppData\Roaming`
 *    sous Windows ; `~/Library/Application Support`, `~/Library/Caches` sous macOS).
 *  - Ignore les noms trop courts (< 4 caractères) et les dossiers système/éditeurs génériques.
 *  - Les éléments détectés sont référencés par identifiants opaques et TOUJOURS envoyés à la
 *    Corbeille système (jamais supprimés définitivement).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import type { AppLeftoverItem, AppLeftoversResult, TrashItemsRequest, TrashItemsResult } from '../../../../shared/types';
import { dirSizeNoFollow, resolveAllowedRoots, trashValidated, validateForDeletion } from '../../safety/index';
import { IS_MAC, IS_WIN, env, joinChild, normalizeSep } from '../../safety/paths';

const FORBIDDEN_TOKENS = new Set([
  'microsoft',
  'windows',
  'apple',
  'google',
  'adobe',
  'intel',
  'nvidia',
  'amd',
  'temp',
  'tmp',
  'cache',
  'caches',
  'packages',
  'programs',
  'common',
  'system',
  'shared',
  'public',
  'default',
  'cleanly',
  'mozilla',
  'chromium',
  'electron',
]);

interface CachedLeftover {
  path: string;
  root: string;
  sizeBytes: number;
}

const scans = new Map<string, Map<string, CachedLeftover>>();

function normalizeName(s: string): string {
  return s
    .replace(/\b(v?\d+(\.\d+)+|x64|x86|64-bit|32-bit|arm64|win64|win32|setup|installer)\b/gi, '')
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase();
}

function candidateRoots(): string[] {
  const home = os.homedir();
  if (IS_WIN) {
    return [
      normalizeSep(env('LOCALAPPDATA') ?? joinChild(home, 'AppData\\Local')),
      normalizeSep(env('APPDATA') ?? joinChild(home, 'AppData\\Roaming')),
    ];
  }
  if (IS_MAC) {
    return [joinChild(home, 'Library/Application Support'), joinChild(home, 'Library/Caches')];
  }
  return [];
}

export async function findAppLeftovers(appName: string, publisher?: string): Promise<AppLeftoversResult> {
  const scanId = 'lo_' + crypto.randomBytes(6).toString('hex');
  const normApp = normalizeName(appName);
  const items: AppLeftoverItem[] = [];
  const cache = new Map<string, CachedLeftover>();

  if (normApp.length < 4 || FORBIDDEN_TOKENS.has(normApp)) {
    scans.set(scanId, cache);
    return { scanId, items };
  }

  const normPub = publisher ? normalizeName(publisher) : '';
  const roots = await resolveAllowedRoots(candidateRoots());
  const seen = new Set<string>();

  const consider = async (fullPath: string, root: string, displayName: string) => {
    const k = fullPath.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    const v = await validateForDeletion(fullPath, { allowedRoots: [root], mode: 'trash' });
    if (!v.ok) return;
    const sizeBytes = await dirSizeNoFollow(v.realPath, 3_000);
    const id = 'loi_' + crypto.randomBytes(6).toString('hex');
    cache.set(id, { path: v.realPath, root, sizeBytes });
    items.push({ id, name: displayName, path: v.realPath, sizeBytes });
  };

  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const normEntry = normalizeName(e.name);
      if (normEntry.length < 4 || FORBIDDEN_TOKENS.has(normEntry)) continue;
      const childPath = joinChild(root, e.name);
      if (normEntry === normApp) {
        await consider(childPath, root, e.name);
      } else if (normPub && normPub.length >= 4 && !FORBIDDEN_TOKENS.has(normPub) && normEntry === normPub) {
        // Vérifier un sous-dossier correspondant exactement à l'application dans le dossier éditeur.
        try {
          const subs = await fs.promises.readdir(childPath, { withFileTypes: true });
          for (const s of subs) {
            if (!s.isDirectory() || s.isSymbolicLink()) continue;
            if (normalizeName(s.name) === normApp) {
              await consider(joinChild(childPath, s.name), root, `${e.name}\\${s.name}`);
            }
          }
        } catch {
          /* ignore */
        }
      }
    }
  }

  items.sort((a, b) => b.sizeBytes - a.sizeBytes);
  // Garder les 5 derniers scans en mémoire.
  if (scans.size > 5) {
    const oldest = scans.keys().next().value;
    if (oldest) scans.delete(oldest);
  }
  scans.set(scanId, cache);
  return { scanId, items };
}

export async function trashAppLeftovers(req: TrashItemsRequest): Promise<TrashItemsResult> {
  const cache = scans.get(req.scanId);
  if (!cache) {
    return { trashedCount: 0, freedBytes: 0, failed: req.itemIds.map((itemId) => ({ itemId, reason: 'Analyse expirée.' })) };
  }
  let trashedCount = 0;
  let freedBytes = 0;
  const failed: Array<{ itemId: string; reason: string }> = [];

  for (const itemId of [...new Set(req.itemIds)]) {
    const entry = cache.get(itemId);
    if (!entry) {
      failed.push({ itemId, reason: 'Élément inconnu.' });
      continue;
    }
    const v = await validateForDeletion(entry.path, { allowedRoots: [entry.root], mode: 'trash' });
    if (!v.ok) {
      failed.push({ itemId, reason: v.reason });
      continue;
    }
    const r = await trashValidated(v.realPath, entry.sizeBytes);
    if (r.ok) {
      trashedCount++;
      freedBytes += r.bytes;
      cache.delete(itemId);
    } else {
      failed.push({ itemId, reason: r.reason });
    }
  }
  return { trashedCount, freedBytes, failed };
}
