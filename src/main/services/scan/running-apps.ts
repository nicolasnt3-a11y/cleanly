/**
 * Détection et fermeture propre des navigateurs / applications qui verrouillent leurs caches.
 * Liste strictement blanche côté processus principal : l'interface ne peut fermer aucun autre processus.
 */
import type { CleanCategoryId, RunningCacheApp } from '../../../../shared/types';
import { IS_MAC, IS_WIN, joinChild } from '../../safety/paths';
import { run } from '../../util/exec';

interface KnownApp {
  processName: string;
  label: string;
  categoryId: CleanCategoryId;
  winImage: string;
  macName: string;
}

const KNOWN_APPS: readonly KnownApp[] = [
  { processName: 'chrome', label: 'Google Chrome', categoryId: 'browser-cache', winImage: 'chrome.exe', macName: 'Google Chrome' },
  { processName: 'msedge', label: 'Microsoft Edge', categoryId: 'browser-cache', winImage: 'msedge.exe', macName: 'Microsoft Edge' },
  { processName: 'brave', label: 'Brave', categoryId: 'browser-cache', winImage: 'brave.exe', macName: 'Brave Browser' },
  { processName: 'firefox', label: 'Firefox', categoryId: 'browser-cache', winImage: 'firefox.exe', macName: 'firefox' },
  { processName: 'opera', label: 'Opera', categoryId: 'browser-cache', winImage: 'opera.exe', macName: 'Opera' },
  { processName: 'vivaldi', label: 'Vivaldi', categoryId: 'browser-cache', winImage: 'vivaldi.exe', macName: 'Vivaldi' },
  { processName: 'zen', label: 'Zen Browser', categoryId: 'browser-cache', winImage: 'zen.exe', macName: 'zen' },
  { processName: 'discord', label: 'Discord', categoryId: 'app-cache', winImage: 'Discord.exe', macName: 'Discord' },
  { processName: 'spotify', label: 'Spotify', categoryId: 'app-cache', winImage: 'Spotify.exe', macName: 'Spotify' },
  { processName: 'slack', label: 'Slack', categoryId: 'app-cache', winImage: 'slack.exe', macName: 'Slack' },
  { processName: 'teams', label: 'Microsoft Teams', categoryId: 'app-cache', winImage: 'ms-teams.exe', macName: 'Microsoft Teams' },
  { processName: 'steam', label: 'Steam', categoryId: 'app-cache', winImage: 'steam.exe', macName: 'steam_osx' },
];

const BY_NAME = new Map(KNOWN_APPS.map((a) => [a.processName, a]));

function sysExe(name: string): string {
  const root = process.env.SystemRoot || 'C:\\Windows';
  return joinChild(root, `System32\\${name}`);
}

export async function detectRunningCacheApps(categoryIds: CleanCategoryId[]): Promise<RunningCacheApp[]> {
  const wanted = new Set(categoryIds);
  const candidates = KNOWN_APPS.filter((a) => wanted.has(a.categoryId));
  if (candidates.length === 0) return [];

  if (IS_WIN) {
    const r = await run(sysExe('tasklist.exe'), ['/FO', 'CSV', '/NH'], { timeoutMs: 8_000 });
    if (r.code !== 0) return [];
    const running = new Set<string>();
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = /^"([^"]+)"/.exec(line.trim());
      if (m?.[1]) running.add(m[1].toLowerCase());
    }
    return candidates
      .filter((a) => running.has(a.winImage.toLowerCase()))
      .map(({ processName, label, categoryId }) => ({ processName, label, categoryId }));
  }

  if (IS_MAC) {
    const r = await run('/bin/ps', ['-Axo', 'comm='], { timeoutMs: 8_000 });
    if (r.code !== 0) return [];
    const lines = r.stdout.toLowerCase();
    return candidates
      .filter((a) => lines.includes(a.macName.toLowerCase()))
      .map(({ processName, label, categoryId }) => ({ processName, label, categoryId }));
  }

  return [];
}

/** Ferme proprement uniquement les applications de la liste blanche demandées. */
export async function closeRunningCacheApps(processNames: string[]): Promise<{ closed: string[]; failed: string[] }> {
  const closed: string[] = [];
  const failed: string[] = [];
  const unique = [...new Set(processNames)].map((n) => BY_NAME.get(n)).filter((a): a is KnownApp => !!a);

  for (const app of unique) {
    if (IS_WIN) {
      // Fermeture douce d'abord (WM_CLOSE), puis /F uniquement si l'image est toujours présente.
      await run(sysExe('taskkill.exe'), ['/IM', app.winImage, '/T'], { timeoutMs: 6_000 });
      await new Promise((r) => setTimeout(r, 400));
      const check = await run(sysExe('tasklist.exe'), ['/FI', `IMAGENAME eq ${app.winImage}`, '/FO', 'CSV', '/NH'], { timeoutMs: 5_000 });
      if (check.stdout.toLowerCase().includes(`"${app.winImage.toLowerCase()}"`)) {
        const force = await run(sysExe('taskkill.exe'), ['/IM', app.winImage, '/F', '/T'], { timeoutMs: 6_000 });
        if (force.code === 0) closed.push(app.processName);
        else failed.push(app.processName);
      } else {
        closed.push(app.processName);
      }
    } else if (IS_MAC) {
      const r = await run('/usr/bin/osascript', ['-e', `tell application "${app.macName}" to quit`], { timeoutMs: 6_000 });
      if (r.code === 0) closed.push(app.processName);
      else failed.push(app.processName);
    }
  }
  return { closed, failed };
}
