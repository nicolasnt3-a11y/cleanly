/**
 * Nettoyage système élevé (Windows UAC ponctuel) :
 *  - Redérive côté main uniquement les emplacements `admin: true` des catégories demandées
 *    (Windows\Temp, SoftwareDistribution\Download, DeliveryOptimization, Logs CBS/DISM/Panther,
 *    Minidump, ProgramData\WER, NVIDIA Downloader).
 *  - Exécute optionnellement `DISM /Online /Cleanup-Image /StartComponentCleanup` (WinSxS).
 *  - Une seule invite UAC, aucun chemin fourni par l'interface.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AdminCleanRequest, AdminCleanResult, Settings } from '../../../../shared/types';
import { dirSizeNoFollow, getProtection, resolveAllowedRoots, syntaxReason } from '../../safety/index';
import { IS_WIN, isSameOrInside, joinChild } from '../../safety/paths';
import { psQuote, runPowerShell } from '../../util/exec';
import { getDrives } from '../../safety/drives';
import { deriveCategory } from './locations';

const DAY_HOURS = 24;

async function systemFreeBytes(): Promise<number> {
  const drives = await getDrives(true);
  const sys = drives.find((d) => d.isSystem) ?? drives[0];
  return sys?.freeBytes ?? 0;
}

export async function runAdminClean(req: AdminCleanRequest, settings: Settings): Promise<AdminCleanResult> {
  if (!IS_WIN) {
    return { ok: false, freedBytes: 0, message: 'Le nettoyage administrateur UAC est spécifique à Windows.' };
  }

  const prot = await getProtection();
  const targets: Array<{ root: string; minAgeHours: number }> = [];
  const seen = new Set<string>();

  for (const id of [...new Set(req.categoryIds)]) {
    const def = await deriveCategory(id, settings).catch(() => null);
    if (!def || def.mode !== 'permanent') continue;
    const minAgeHours = def.minAgeMs > 0 ? Math.max(1, Math.round(def.minAgeMs / 3_600_000)) : 0;
    for (const loc of def.locations) {
      if (!loc.admin && !def.requiresAdmin) continue;
      if (syntaxReason(loc.root)) continue;
      const [rp] = await resolveAllowedRoots([loc.root]);
      if (!rp) continue;
      // Garde-fou strict : seules les racines explicitement whitelistes dans allowedWithin sont éligibles.
      if (!prot.allowedWithin.some((a) => isSameOrInside(rp, a))) continue;
      const k = rp.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      targets.push({ root: rp, minAgeHours: id === 'win-system-temp' ? Math.max(minAgeHours, DAY_HOURS) : minAgeHours });
    }
  }

  if (targets.length === 0 && !req.includeDism) {
    return { ok: false, freedBytes: 0, message: 'Aucun emplacement administrateur éligible à nettoyer.' };
  }

  let beforeDirBytes = 0;
  for (const t of targets) beforeDirBytes += await dirSizeNoFollow(t.root, 6_000);
  const beforeFree = req.includeDism ? await systemFreeBytes() : 0;

  const lines: string[] = ['$ErrorActionPreference = "SilentlyContinue"'];
  for (const t of targets) {
    const q = psQuote(t.root);
    if (t.minAgeHours > 0) {
      lines.push(
        `if (Test-Path -LiteralPath ${q}) {`,
        `  $cut = (Get-Date).AddHours(-${t.minAgeHours})`,
        `  Get-ChildItem -LiteralPath ${q} -Recurse -File -Force | Where-Object { $_.LastWriteTime -lt $cut -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } | Remove-Item -Force`,
        `}`,
      );
    } else {
      lines.push(
        `if (Test-Path -LiteralPath ${q}) {`,
        `  Get-ChildItem -LiteralPath ${q} -Recurse -File -Force | Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } | Remove-Item -Force`,
        `  Get-ChildItem -LiteralPath ${q} -Recurse -Directory -Force | Sort-Object { $_.FullName.Length } -Descending | Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -and @(Get-ChildItem -LiteralPath $_.FullName -Force).Count -eq 0 } | Remove-Item -Force`,
        `}`,
      );
    }
  }
  if (req.includeDism) {
    const dismExe = joinChild(process.env.SystemRoot || 'C:\\Windows', 'System32\\dism.exe');
    lines.push(`& ${psQuote(dismExe)} /Online /Cleanup-Image /StartComponentCleanup /Quiet`);
  }

  const tmpDir = fs.realpathSync.native(os.tmpdir());
  const scriptPath = path.join(tmpDir, `cleanly-admin-${process.pid}-${Date.now()}.ps1`);
  await fs.promises.writeFile(scriptPath, lines.join('\r\n'), 'utf8');

  try {
    const psExe = joinChild(process.env.SystemRoot || 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    const argStr = `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${scriptPath}"`;
    const launcher =
      `try { $p = Start-Process -FilePath ${psQuote(psExe)} -ArgumentList ${psQuote(argStr)} ` +
      `-Verb RunAs -Wait -PassThru -WindowStyle Hidden; "ok:$($p.ExitCode)" } catch { "declined" }`;
    const r = await runPowerShell(launcher, { timeoutMs: req.includeDism ? 15 * 60_000 : 5 * 60_000 });
    if (r.stdout.includes('declined')) {
      return { ok: false, declined: true, freedBytes: 0, message: "L'autorisation administrateur a été refusée." };
    }
    if (r.timedOut || r.spawnError) {
      return { ok: false, freedBytes: 0, message: 'Le nettoyage administrateur a expiré ou échoué.' };
    }

    let afterDirBytes = 0;
    for (const t of targets) afterDirBytes += await dirSizeNoFollow(t.root, 6_000);
    const dirFreed = Math.max(0, beforeDirBytes - afterDirBytes);
    const diskFreed = req.includeDism ? Math.max(0, (await systemFreeBytes()) - beforeFree) : 0;
    const freedBytes = Math.max(dirFreed, diskFreed);

    return {
      ok: true,
      freedBytes,
      dismRan: !!req.includeDism,
      message: req.includeDism
        ? 'Nettoyage système et WinSxS (DISM) terminé.'
        : 'Nettoyage système administrateur terminé.',
    };
  } finally {
    await fs.promises.rm(scriptPath, { force: true }).catch(() => undefined);
  }
}
