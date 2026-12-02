/**
 * Détection des nouvelles versions via l'API publique GitHub Releases.
 *
 * Aucun exécutable n'est téléchargé ni exécuté automatiquement : si une version
 * plus récente existe, l'application propose d'ouvrir le lien HTTPS officiel
 * (installateur adapté à la plateforme ou page de la release) dans le navigateur.
 */
import type { Result, UpdateCheckResult } from '../../../shared/types';

export const GITHUB_REPO = 'nicolasnt3-a11y/cleanly';
const LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const ALLOWED_PREFIX = `https://github.com/${GITHUB_REPO}/`;
const TIMEOUT_MS = 10_000;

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
  // Une version stable (sans pré-version) est plus récente qu'une pré-version de même numéro.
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

function pickDownloadUrl(assets: ReleaseAsset[], releaseUrl: string): string {
  const list = assets.filter(
    (a): a is { name: string; browser_download_url: string } =>
      typeof a.name === 'string' &&
      typeof a.browser_download_url === 'string' &&
      a.browser_download_url.startsWith(ALLOWED_PREFIX),
  );
  if (process.platform === 'win32') {
    const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
    const preferred = isPortable
      ? list.find((a) => /portable\.exe$/i.test(a.name))
      : list.find((a) => /setup.*\.exe$/i.test(a.name));
    const fallbackWin = list.find((a) => /\.exe$/i.test(a.name));
    return (preferred ?? fallbackWin)?.browser_download_url ?? releaseUrl;
  }
  if (process.platform === 'darwin') {
    const archTag = process.arch === 'arm64' ? 'arm64' : 'x64';
    const preferred = list.find((a) => new RegExp(`mac-${archTag}\\.dmg$`, 'i').test(a.name));
    const fallbackMac = list.find((a) => /\.dmg$/i.test(a.name));
    return (preferred ?? fallbackMac)?.browser_download_url ?? releaseUrl;
  }
  return releaseUrl;
}

export async function checkForUpdates(currentVersion: string): Promise<Result<UpdateCheckResult>> {
  try {
    const res = await fetch(LATEST_RELEASE_API, {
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
    const downloadUrl = pickDownloadUrl(assets, releaseUrl);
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
