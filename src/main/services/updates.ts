/**
 * Détection et installation intégrée des nouvelles versions via GitHub Releases.
 *
 * - Interroge l'API publique GitHub Releases (`nicolasnt3-a11y/cleanly`) via `net.fetch`
 *   (pile réseau Chromium : respecte le proxy et les certificats système).
 * - Télécharge directement l'installateur officiel de l'OS dans le dossier temporaire
 *   avec suivi de progression, puis le lance et ferme Cleanly pour appliquer la mise à jour
 *   sans jamais avoir à ouvrir GitHub dans le navigateur.
 */
import { app, net, shell } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Result, UpdateCheckResult, UpdateDownloadProgress, UpdateInstallResult } from '../../../shared/types';

export const GITHUB_REPO = 'nicolasnt3-a11y/cleanly';
const LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const ALLOWED_PREFIX = `https://github.com/${GITHUB_REPO}/`;
const ALLOWED_DOWNLOAD_PREFIX = `https://github.com/${GITHUB_REPO}/releases/download/`;
const TIMEOUT_MS = 12_000;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

function parseSemver(raw: string): ParsedSemver | null {
  const m = raw.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? '',
  };
}

/** Retourne > 0 si `a` est plus récente que `b`, 0 si égales, < 0 sinon. */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  return pa.prerelease.localeCompare(pb.prerelease);
}

interface ReleaseAsset {
  name?: unknown;
  browser_download_url?: unknown;
}

function safeGithubUrl(url: unknown, fallback: string): string {
  return typeof url === 'string' && url.startsWith(ALLOWED_PREFIX) ? url : fallback;
}

function pickDownloadAsset(assets: ReleaseAsset[]): { name: string; url: string } | null {
  const list = assets.filter(
    (a): a is { name: string; browser_download_url: string } =>
      typeof a.name === 'string' &&
      typeof a.browser_download_url === 'string' &&
      a.browser_download_url.startsWith(ALLOWED_DOWNLOAD_PREFIX),
  );
  if (process.platform === 'win32') {
    const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
    const preferred = isPortable
      ? list.find((a) => /portable\.exe$/i.test(a.name))
      : list.find((a) => /setup.*\.exe$/i.test(a.name));
    const fallbackWin = list.find((a) => /\.exe$/i.test(a.name));
    const hit = preferred ?? fallbackWin;
    return hit ? { name: hit.name, url: hit.browser_download_url } : null;
  }
  if (process.platform === 'darwin') {
    const archTag = process.arch === 'arm64' ? 'arm64' : 'x64';
    const preferred = list.find((a) => new RegExp(`mac-${archTag}\\.dmg$`, 'i').test(a.name));
    const fallbackMac = list.find((a) => /\.dmg$/i.test(a.name));
    const hit = preferred ?? fallbackMac;
    return hit ? { name: hit.name, url: hit.browser_download_url } : null;
  }
  return null;
}

function doFetch(url: string, init: RequestInit): Promise<Response> {
  if (typeof net?.fetch === 'function') return net.fetch(url, init);
  return fetch(url, init);
}

export async function checkForUpdates(currentVersion: string): Promise<Result<UpdateCheckResult>> {
  try {
    const res = await doFetch(LATEST_RELEASE_API, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `Cleanly/${currentVersion}`,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 404) {
      return { ok: false, error: 'Aucune version publiée trouvée sur GitHub.' };
    }
    if (res.status === 403 || res.status === 429) {
      return { ok: false, error: 'Limite de requêtes GitHub atteinte. Réessayez plus tard.' };
    }
    if (!res.ok) {
      return { ok: false, error: `Impossible de vérifier les mises à jour (${res.status}).` };
    }
    const data = (await res.json()) as Record<string, unknown>;
    const rawTag = typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
    const latestVersion = rawTag.replace(/^v/i, '');
    if (!latestVersion || !parseSemver(latestVersion)) {
      return { ok: false, error: 'Réponse de version invalide depuis GitHub.' };
    }
    const fallbackReleaseUrl = `https://github.com/${GITHUB_REPO}/releases/latest`;
    const releaseUrl = safeGithubUrl(data.html_url, fallbackReleaseUrl);
    const assets = Array.isArray(data.assets) ? (data.assets as ReleaseAsset[]) : [];
    const asset = pickDownloadAsset(assets);
    const downloadUrl = asset?.url ?? releaseUrl;
    const publishedAt = typeof data.published_at === 'string' ? data.published_at : undefined;
    const updateAvailable = compareVersions(latestVersion, currentVersion) > 0;
    return {
      ok: true,
      value: {
        currentVersion,
        latestVersion,
        updateAvailable,
        downloadUrl,
        releaseUrl,
        publishedAt,
      },
    };
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return { ok: false, error: 'Délai dépassé lors de la vérification des mises à jour.' };
    }
    return { ok: false, error: 'Impossible de vérifier les mises à jour (vérifiez votre connexion Internet).' };
  }
}

/**
 * Télécharge directement l'installateur de la dernière release GitHub dans le dossier temporaire
 * (avec progression en temps réel) puis le lance automatiquement.
 */
export async function downloadAndInstallUpdate(
  currentVersion: string,
  onProgress: (p: UpdateDownloadProgress) => void,
): Promise<Result<UpdateInstallResult>> {
  const check = await checkForUpdates(currentVersion);
  if (!check.ok) return check;
  if (!check.value.updateAvailable) {
    return { ok: true, value: { started: false, message: `Cleanly est déjà à jour (v${currentVersion}).` } };
  }
  const url = check.value.downloadUrl;
  if (!url.startsWith(ALLOWED_DOWNLOAD_PREFIX)) {
    return { ok: false, error: 'Aucun installateur direct disponible pour cette plateforme.' };
  }

  const rawFileName = decodeURIComponent(url.split('/').pop() || `Cleanly-Update-${check.value.latestVersion}.exe`);
  const safeFileName = rawFileName.replace(/[^A-Za-z0-9._-]/g, '_');
  const destDir = path.join(fs.realpathSync.native(os.tmpdir()), 'CleanlyUpdates');
  await fs.promises.mkdir(destDir, { recursive: true });
  const destPath = path.join(destDir, safeFileName);
  const tmpPath = `${destPath}.part`;

  try {
    const res = await doFetch(url, {
      headers: { 'User-Agent': `Cleanly/${currentVersion}` },
      redirect: 'follow',
      signal: AbortSignal.timeout(5 * 60_000),
    });
    if (!res.ok || !res.body) {
      return { ok: false, error: `Échec du téléchargement de la mise à jour (${res.status}).` };
    }

    const totalBytes = Number(res.headers.get('content-length') || 0);
    let receivedBytes = 0;
    let lastEmit = 0;
    onProgress({ phase: 'downloading', receivedBytes: 0, totalBytes, fraction: totalBytes > 0 ? 0 : null });

    const out = fs.createWriteStream(tmpPath);
    const reader = res.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          out.write(Buffer.from(value));
          receivedBytes += value.byteLength;
          const now = Date.now();
          if (now - lastEmit >= 120) {
            lastEmit = now;
            onProgress({
              phase: 'downloading',
              receivedBytes,
              totalBytes,
              fraction: totalBytes > 0 ? Math.min(1, receivedBytes / totalBytes) : null,
            });
          }
        }
      }
      await new Promise<void>((resolve, reject) => {
        out.end(() => resolve());
        out.on('error', reject);
      });
    } catch (err) {
      out.destroy();
      await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }

    await fs.promises.rename(tmpPath, destPath);
    onProgress({ phase: 'launching', receivedBytes, totalBytes: totalBytes || receivedBytes, fraction: 1 });

    if (process.platform === 'win32') {
      const child = spawn(destPath, [], { detached: true, stdio: 'ignore' });
      child.unref();
      onProgress({ phase: 'done', receivedBytes, totalBytes: totalBytes || receivedBytes, fraction: 1 });
      // Fermer Cleanly juste après le lancement de l'installateur pour permettre le remplacement des fichiers.
      setTimeout(() => app.quit(), 600);
      return {
        ok: true,
        value: {
          started: true,
          message: `Installateur v${check.value.latestVersion} lancé. Cleanly va se fermer pour terminer la mise à jour.`,
        },
      };
    }

    // macOS : ouvre le .dmg téléchargé directement dans le Finder.
    const openErr = await shell.openPath(destPath);
    onProgress({ phase: 'done', receivedBytes, totalBytes: totalBytes || receivedBytes, fraction: 1 });
    if (openErr) {
      return { ok: false, error: `Impossible d'ouvrir l'image disque : ${openErr}` };
    }
    return {
      ok: true,
      value: {
        started: true,
        message: `Image v${check.value.latestVersion} ouverte. Glissez Cleanly dans Applications.`,
      },
    };
  } catch (err) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return { ok: false, error: 'Le téléchargement de la mise à jour a expiré.' };
    }
    return { ok: false, error: 'Impossible de télécharger la mise à jour (vérifiez votre connexion Internet).' };
  }
}
