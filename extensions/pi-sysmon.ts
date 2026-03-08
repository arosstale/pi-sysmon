/**
 * pi-sysmon — System Monitor & Resource Manager
 *
 * Real-time system health: RAM, disk, processes, cleanup.
 * Carmack principle: measure everything, cut the waste.
 *
 * /sysmon              → quick health dashboard
 * /sysmon top          → top processes by memory
 * /sysmon hogs         → wasteful processes (>200MB)
 * /sysmon kill <name>  → kill process by name
 * /sysmon clean        → run disk cleanup (npm, pnpm, temp)
 * /sysmon node         → audit all node processes
 * /sysmon chrome       → chrome tab memory breakdown
 * /sysmon disk         → disk usage by directory
 * /sysmon history      → resource snapshots over time
 *
 * Tools: sysmon_status, sysmon_top, sysmon_kill, sysmon_clean
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { execSync } from "node:child_process";

const DIR = join(homedir(), ".pi", "sysmon");
const HISTORY = join(DIR, "history.jsonl");
const RST = "\x1b[0m", B = "\x1b[1m", D = "\x1b[2m";
const G = "\x1b[32m", R = "\x1b[31m", Y = "\x1b[33m", C = "\x1b[36m", M = "\x1b[35m";

function ensureDir() {
  if (!existsSync(DIR)) mkdirSync(DIR, { recursive: true });
}

function ps(cmd: string, timeout = 12000): string {
  try {
    return execSync(`powershell.exe -NoProfile -Command "${cmd}"`, { encoding: "utf-8", timeout }).trim();
  } catch { return ""; }
}

function psFile(script: string, timeout = 15000): string {
  ensureDir();
  const f = join(DIR, "_tmp.ps1");
  writeFileSync(f, script);
  try {
    return execSync(`powershell.exe -NoProfile -File "${f}"`, { encoding: "utf-8", timeout }).trim();
  } catch { return ""; }
}

interface SysStatus {
  ramFreeMB: number;
  ramTotalMB: number;
  ramPct: number;
  diskFreeGB: number;
  diskTotalGB: number;
  diskPct: number;
  procs: number;
  topApps: { name: string; count: number; mb: number }[];
}

function getStatus(): SysStatus {
  const raw = psFile(`
$os = Get-CimInstance Win32_OperatingSystem
$d = Get-PSDrive C
$freeMB = [math]::Round($os.FreePhysicalMemory / 1024)
$totalMB = [math]::Round($os.TotalVisibleMemorySize / 1024)
$pct = [math]::Round((1 - $os.FreePhysicalMemory / $os.TotalVisibleMemorySize) * 100)
$diskFree = [math]::Round($d.Free / 1GB, 1)
$diskTotal = [math]::Round(($d.Free + $d.Used) / 1GB, 1)
$diskPct = [math]::Round($d.Used / ($d.Free + $d.Used) * 100)
$procs = (Get-Process).Count

$top = Get-Process | Group-Object Name | ForEach-Object {
  [PSCustomObject]@{ N = $_.Name; C = $_.Count; M = [math]::Round(($_.Group | Measure-Object WS -Sum).Sum/1MB) }
} | Sort-Object M -Descending | Select-Object -First 10

$topJson = $top | ConvertTo-Json -Compress
Write-Output "$freeMB|$totalMB|$pct|$diskFree|$diskTotal|$diskPct|$procs|$topJson"
  `);

  const parts = raw.split("|");
  let topApps: any[] = [];
  try {
    const jsonStr = parts.slice(7).join("|");
    const parsed = JSON.parse(jsonStr);
    topApps = (Array.isArray(parsed) ? parsed : [parsed]).map((a: any) => ({
      name: a.N, count: a.C, mb: a.M
    }));
  } catch {}

  return {
    ramFreeMB: parseInt(parts[0]) || 0,
    ramTotalMB: parseInt(parts[1]) || 0,
    ramPct: parseInt(parts[2]) || 0,
    diskFreeGB: parseFloat(parts[3]) || 0,
    diskTotalGB: parseFloat(parts[4]) || 0,
    diskPct: parseInt(parts[5]) || 0,
    procs: parseInt(parts[6]) || 0,
    topApps,
  };
}

function ramColor(pct: number): string {
  return pct > 90 ? R : pct > 75 ? Y : G;
}
function diskColor(freeGB: number): string {
  return freeGB < 10 ? R : freeGB < 30 ? Y : G;
}

function bar(pct: number, width = 20): string {
  const filled = Math.round(pct / (100 / width));
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function snapshot(s: SysStatus) {
  ensureDir();
  appendFileSync(HISTORY, JSON.stringify({
    ts: new Date().toISOString(),
    ramFreeMB: s.ramFreeMB,
    ramPct: s.ramPct,
    diskFreeGB: s.diskFreeGB,
    procs: s.procs,
  }) + "\n");
}

function dashboard(s: SysStatus): string {
  snapshot(s);
  const rc = ramColor(s.ramPct);
  const dc = diskColor(s.diskFreeGB);

  let out = `${B}${C}⚡ System Monitor${RST}\n\n`;
  out += `  ${B}RAM${RST}   ${rc}${bar(s.ramPct)}${RST} ${rc}${s.ramPct}%${RST}  ${s.ramFreeMB.toLocaleString()} MB free / ${s.ramTotalMB.toLocaleString()} MB\n`;
  out += `  ${B}Disk${RST}  ${dc}${bar(s.diskPct)}${RST} ${dc}${s.diskPct}%${RST}  ${s.diskFreeGB} GB free / ${s.diskTotalGB} GB\n`;
  out += `  ${B}Procs${RST} ${s.procs}\n\n`;

  out += `  ${B}Top by Memory:${RST}\n`;
  for (const app of s.topApps.slice(0, 8)) {
    const color = app.mb > 500 ? R : app.mb > 200 ? Y : D;
    out += `    ${color}${app.name.padEnd(22)}${RST} ${String(app.mb).padStart(5)} MB  (${app.count} procs)\n`;
  }

  // Warnings
  const warnings: string[] = [];
  if (s.ramPct > 90) warnings.push(`RAM critical: ${s.ramFreeMB} MB free`);
  if (s.diskFreeGB < 10) warnings.push(`Disk critical: ${s.diskFreeGB} GB free`);
  const chrome = s.topApps.find(a => a.name === "chrome");
  if (chrome && chrome.mb > 1000) warnings.push(`Chrome: ${chrome.mb} MB across ${chrome.count} tabs`);

  if (warnings.length) {
    out += `\n  ${R}${B}Warnings:${RST}\n`;
    for (const w of warnings) out += `    ${R}⚠ ${w}${RST}\n`;
  }

  return out;
}

function getNodeAudit(): string {
  const raw = psFile(`
Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' } |
  Select-Object ProcessId,
    @{N='MB';E={[math]::Round($_.WorkingSetSize/1MB)}},
    @{N='Cmd';E={
      $c = $_.CommandLine
      if ($c.Length -gt 100) { $c.Substring(0, 100) + '...' } else { $c }
    }} |
  Sort-Object MB -Descending |
  Format-Table -AutoSize -Wrap | Out-String
  `);
  return raw || "No node processes found.";
}

function getChromeAudit(): string {
  const raw = psFile(`
$chrome = Get-Process chrome -ErrorAction SilentlyContinue
if (-not $chrome) { Write-Output "Chrome not running."; exit }
$total = [math]::Round(($chrome | Measure-Object WS -Sum).Sum/1MB)
Write-Output "Chrome: $($chrome.Count) processes, $total MB total"
Write-Output ""
$chrome | Sort-Object WS -Descending | Select-Object -First 15 Id,
  @{N='MB';E={[math]::Round($_.WS/1MB)}},
  @{N='Threads';E={$_.Threads.Count}},
  @{N='CPU_s';E={[math]::Round($_.CPU, 1)}} |
  Format-Table -AutoSize | Out-String
  `);
  return raw || "Chrome not running.";
}

function getDiskBreakdown(): string {
  const raw = psFile(`
$dirs = @(
  "$env:LOCALAPPDATA\\npm-cache",
  "$env:LOCALAPPDATA\\pnpm",
  "$env:LOCALAPPDATA\\nvm",
  "$env:LOCALAPPDATA\\Temp",
  "$env:LOCALAPPDATA\\Docker",
  "$env:LOCALAPPDATA\\Programs",
  "$env:APPDATA\\npm",
  "$env:USERPROFILE\\Downloads",
  "$env:USERPROFILE\\Music",
  "$env:USERPROFILE\\Documents",
  "$env:USERPROFILE\\Projects"
)
foreach ($d in $dirs) {
  if (Test-Path $d) {
    try {
      $size = (Get-ChildItem $d -Recurse -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
      if ($size -gt 100MB) {
        '{0,-40} {1,8:N1} GB' -f $d.Replace($env:USERPROFILE, '~'), ($size/1GB)
      }
    } catch {}
  }
}
  `);
  return raw || "Could not scan directories.";
}

function runClean(): string {
  const results: string[] = [];

  // npm cache
  try {
    execSync("npm cache clean --force", { encoding: "utf-8", timeout: 30000 });
    results.push("npm cache: cleaned");
  } catch { results.push("npm cache: failed"); }

  // pnpm store
  try {
    execSync("pnpm store prune", { encoding: "utf-8", timeout: 30000 });
    results.push("pnpm store: pruned");
  } catch { results.push("pnpm store: skipped (not installed or empty)"); }

  // Windows temp (files older than 7 days)
  const tempResult = psFile(`
$before = (Get-ChildItem $env:TEMP -Recurse -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
Get-ChildItem $env:TEMP -Recurse -Force -ErrorAction SilentlyContinue |
  Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-7) -and -not $_.PSIsContainer } |
  Remove-Item -Force -ErrorAction SilentlyContinue
$after = (Get-ChildItem $env:TEMP -Recurse -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
'Cleaned: {0:N0} MB' -f (($before - $after) / 1MB)
  `);
  results.push(`Temp files: ${tempResult}`);

  return results.join("\n");
}

function killByName(name: string): string {
  const result = psFile(`
$procs = Get-Process -Name '${name}' -ErrorAction SilentlyContinue
if (-not $procs) { Write-Output "No process named '${name}' found."; exit }
$count = $procs.Count
$mb = [math]::Round(($procs | Measure-Object WS -Sum).Sum/1MB)
Stop-Process -Name '${name}' -Force -ErrorAction SilentlyContinue
Write-Output "Killed $count '${name}' processes (freed ~$mb MB)"
  `);
  return result;
}

function getHistory(limit = 20): string {
  if (!existsSync(HISTORY)) return "No history yet. Run /sysmon to start tracking.";
  const lines = readFileSync(HISTORY, "utf-8").trim().split("\n").filter(Boolean);
  const entries = lines.slice(-limit).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (!entries.length) return "No history entries.";

  let out = `${B}${C}📈 Resource History${RST} (last ${entries.length})\n\n`;
  out += `  ${"Time".padEnd(22)} ${"RAM Free".padStart(10)} ${"RAM %".padStart(7)} ${"Disk Free".padStart(10)} ${"Procs".padStart(6)}\n`;
  out += `  ${"─".repeat(22)} ${"─".repeat(10)} ${"─".repeat(7)} ${"─".repeat(10)} ${"─".repeat(6)}\n`;

  for (const e of entries) {
    const time = (e.ts || "").replace("T", " ").slice(0, 19);
    const rc = e.ramPct > 90 ? R : e.ramPct > 75 ? Y : G;
    const dc = e.diskFreeGB < 10 ? R : e.diskFreeGB < 30 ? Y : G;
    out += `  ${D}${time}${RST} ${rc}${String(e.ramFreeMB + " MB").padStart(10)}${RST} ${rc}${String(e.ramPct + "%").padStart(7)}${RST} ${dc}${String(e.diskFreeGB + " GB").padStart(10)}${RST} ${String(e.procs).padStart(6)}\n`;
  }
  return out;
}

export default function (pi: ExtensionAPI) {
  ensureDir();

  pi.registerCommand("sysmon", {
    description: "System monitor: /sysmon [top|hogs|kill|clean|node|chrome|disk|history]",
    handler: async (args, ctx) => {
      const parts = (args || "").trim().split(/\s+/);
      const cmd = parts[0] || "";

      if (!cmd || cmd === "status") {
        const s = getStatus();
        return dashboard(s);
      }

      if (cmd === "top") {
        const s = getStatus();
        snapshot(s);
        let out = `${B}${C}📊 Top Processes by Memory${RST}\n\n`;
        for (const app of s.topApps) {
          const color = app.mb > 500 ? R : app.mb > 200 ? Y : D;
          const pct = s.ramTotalMB ? Math.round(app.mb / s.ramTotalMB * 100) : 0;
          out += `  ${color}${app.name.padEnd(22)}${RST} ${String(app.mb).padStart(6)} MB  ${D}(${app.count} procs, ${pct}% RAM)${RST}\n`;
        }
        return out;
      }

      if (cmd === "hogs") {
        const s = getStatus();
        const hogs = s.topApps.filter(a => a.mb > 200);
        if (!hogs.length) return `${G}No processes using >200 MB.${RST}`;
        let out = `${B}${R}🐷 Memory Hogs (>200 MB)${RST}\n\n`;
        let totalHog = 0;
        for (const app of hogs) {
          totalHog += app.mb;
          out += `  ${R}${app.name.padEnd(22)}${RST} ${String(app.mb).padStart(6)} MB  (${app.count} procs)\n`;
        }
        out += `\n  ${D}Total hog memory: ${totalHog.toLocaleString()} MB${RST}`;
        return out;
      }

      if (cmd === "kill") {
        const name = parts[1];
        if (!name) return `${Y}Usage:${RST} /sysmon kill <process-name>\nExample: /sysmon kill Discord`;
        return killByName(name);
      }

      if (cmd === "clean") {
        return `${B}${C}🧹 Disk Cleanup${RST}\n\n${runClean()}`;
      }

      if (cmd === "node") {
        return `${B}${C}📦 Node Process Audit${RST}\n\n${getNodeAudit()}`;
      }

      if (cmd === "chrome") {
        return `${B}${C}🌐 Chrome Audit${RST}\n\n${getChromeAudit()}`;
      }

      if (cmd === "disk") {
        return `${B}${C}💾 Disk Usage${RST}\n\n${getDiskBreakdown()}`;
      }

      if (cmd === "history") {
        const limit = parseInt(parts[1]) || 20;
        return getHistory(limit);
      }

      return `${B}${C}⚡ System Monitor${RST}\n  /sysmon          — dashboard\n  /sysmon top       — top processes\n  /sysmon hogs      — memory hogs (>200MB)\n  /sysmon kill <n>  — kill by name\n  /sysmon clean     — disk cleanup\n  /sysmon node      — node process audit\n  /sysmon chrome    — chrome tab breakdown\n  /sysmon disk      — disk usage\n  /sysmon history   — resource snapshots`;
    }
  });

  pi.registerTool({
    name: "sysmon_status",
    description: "Get system health: RAM usage, disk space, top processes, warnings. Returns structured data.",
    parameters: Type.Object({}),
    execute: async () => {
      const s = getStatus();
      snapshot(s);
      return JSON.stringify(s, null, 2);
    }
  });

  pi.registerTool({
    name: "sysmon_top",
    description: "Get top processes grouped by name with total memory usage. Use to identify what's eating RAM.",
    parameters: Type.Object({
      limit: Type.Optional(Type.Number({ description: "Number of top processes (default: 10)" })),
    }),
    execute: async (params) => {
      const s = getStatus();
      return JSON.stringify(s.topApps.slice(0, params.limit || 10), null, 2);
    }
  });

  pi.registerTool({
    name: "sysmon_kill",
    description: "Kill all processes by name. Returns count killed and MB freed.",
    parameters: Type.Object({
      name: Type.String({ description: "Process name (e.g., Discord, Zoom, FL64, chrome)" }),
    }),
    execute: async (params) => killByName(params.name),
  });

  pi.registerTool({
    name: "sysmon_clean",
    description: "Run disk cleanup: npm cache, pnpm store prune, Windows temp files >7 days old.",
    parameters: Type.Object({}),
    execute: async () => runClean(),
  });
}
