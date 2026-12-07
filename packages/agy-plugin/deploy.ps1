param(
  [string]$TargetDir = "$env:USERPROFILE\.gemini\config\plugins\dsh-memory"
)

$ErrorActionPreference = "Stop"
$SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$TargetDir = [System.IO.Path]::GetFullPath($TargetDir)

Write-Host "=== 1. Syntax check all .mjs files ==="
$mjsFiles = Get-ChildItem -Path $SourceDir -Recurse -Filter "*.mjs" | Where-Object { $_.FullName -notmatch "\\node_modules\\" }
foreach ($f in $mjsFiles) {
  & node --check $f.FullName
  if ($LASTEXITCODE -ne 0) {
    throw "Syntax check failed: $($f.FullName)"
  }
}
Write-Host "Syntax check passed ($($mjsFiles.Count) files)."

Write-Host "=== 2. Copy plugin bundle to $TargetDir ==="
if (-not (Test-Path -LiteralPath $TargetDir)) {
  New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}

$topFiles = @("package.json", "plugin.json", "hooks.json", "README.md")
$subDirs = @("lib", "mcp", "hooks", "tools", "rules", "skills")
$allowedTopFiles = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
foreach ($tf in ($topFiles + @("mcp_config.json"))) { [void]$allowedTopFiles.Add($tf) }
$allowedSubDirs = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
foreach ($sd in ($subDirs + @("vendor"))) { [void]$allowedSubDirs.Add($sd) }

# Remove stale top-level files/extra dirs without deleting watched plugin subdirectories
foreach ($item in (Get-ChildItem -LiteralPath $TargetDir -Force)) {
  if ($item.PSIsContainer) {
    if (-not $allowedSubDirs.Contains($item.Name)) {
      try { Remove-Item -LiteralPath $item.FullName -Recurse -Force } catch {}
    }
  } elseif (-not $allowedTopFiles.Contains($item.Name)) {
    Remove-Item -LiteralPath $item.FullName -Force
  }
}

foreach ($tf in $topFiles) {
  Copy-Item -LiteralPath (Join-Path $SourceDir $tf) -Destination (Join-Path $TargetDir $tf) -Force
}

foreach ($sd in $subDirs) {
  $srcSub = Join-Path $SourceDir $sd
  $destSub = Join-Path $TargetDir $sd
  if (Test-Path -LiteralPath $srcSub) {
    if (-not (Test-Path -LiteralPath $destSub)) {
      New-Item -ItemType Directory -Path $destSub -Force | Out-Null
    } else {
      # Remove stale files inside destSub without removing directory nodes (safe under active file watchers)
      $srcPrefix = $srcSub.TrimEnd("\") + "\"
      $destPrefix = $destSub.TrimEnd("\") + "\"
      foreach ($df in (Get-ChildItem -LiteralPath $destSub -Recurse -File -Force)) {
        $rel = $df.FullName.Substring($destPrefix.Length)
        if (-not (Test-Path -LiteralPath (Join-Path $srcSub $rel))) {
          Remove-Item -LiteralPath $df.FullName -Force
        }
      }
    }
    Copy-Item -Path (Join-Path $srcSub "*") -Destination $destSub -Recurse -Force
  }
}

Write-Host "=== 2b. Bundle single-source @dsh-memory/core into vendor/memory-core/src ==="
$coreSrc = Join-Path (Split-Path -Parent $SourceDir) "memory-core\src"
if (-not (Test-Path -LiteralPath $coreSrc)) {
  throw "Single-source memory-core not found at: $coreSrc"
}
$destCore = Join-Path $TargetDir "vendor\memory-core\src"
New-Item -ItemType Directory -Path $destCore -Force | Out-Null
Copy-Item -Path (Join-Path $coreSrc "*") -Destination $destCore -Recurse -Force

Write-Host "=== 3. Stamp mcp_config.json with deployed absolute path ==="
$serverPath = (Join-Path $TargetDir "mcp\server.mjs").Replace("\", "/")
$mcpCfg = @{
  mcpServers = @{
    "dsh-memory" = @{
      command = "node"
      args = @($serverPath)
    }
  }
} | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText((Join-Path $TargetDir "mcp_config.json"), $mcpCfg + "`n", [System.Text.UTF8Encoding]::new($false))

Write-Host "=== 4. Verify deployed files ==="
$required = @(
  "plugin.json",
  "package.json",
  "mcp_config.json",
  "hooks.json",
  "rules\AGENTS.md",
  "skills\memory-check\SKILL.md",
  "skills\memory-dream\SKILL.md",
  "mcp\server.mjs",
  "hooks\session-start.mjs",
  "hooks\pre-tool-use.mjs",
  "hooks\post-tool-use.mjs",
  "hooks\pre-invocation.mjs",
  "tools\dream-lease.mjs",
  "lib\config.mjs",
  "lib\p25-topics.mjs",
  "lib\store.mjs",
  "lib\auth.mjs",
  "lib\guards.mjs",
  "lib\search-bm25.mjs",
  "lib\session-search.mjs",
  "lib\project-match.mjs",
  "lib\metrics.mjs",
  "lib\reminders.mjs",
  "lib\tools-core.mjs"
)
foreach ($r in $required) {
  $p = Join-Path $TargetDir $r
  if (-not (Test-Path $p)) {
    throw "Missing deployed file: $p"
  }
}

Write-Host "=== 5. Validate JSON manifests (hooks.json, plugin.json, mcp_config.json, package.json) ==="
$jsonTargets = @(
  (Join-Path $TargetDir "hooks.json"),
  (Join-Path $TargetDir "plugin.json"),
  (Join-Path $TargetDir "mcp_config.json"),
  (Join-Path $TargetDir "package.json")
)
$validateJs = @'
const fs = require("fs");
const files = process.argv.slice(1).filter((f) => f && f !== "-" && f.endsWith(".json"));
if (files.length !== 4) {
  throw new Error(`Expected 4 json files, got ${files.length}`);
}
for (const f of files) {
  const raw = fs.readFileSync(f, "utf8");
  if (raw.charCodeAt(0) === 0xFEFF) {
    throw new Error(`UTF-8 BOM detected in ${f}`);
  }
  const obj = JSON.parse(raw);
  if (!obj || typeof obj !== "object") {
    throw new Error(`Invalid JSON object in ${f}`);
  }
}
const hooks = JSON.parse(fs.readFileSync(files[0], "utf8"));
const lc = hooks["dsh-memory-lifecycle"];
if (!lc || !Array.isArray(lc.SessionStart) || !Array.isArray(lc.PreToolUse) || !Array.isArray(lc.PostToolUse) || !Array.isArray(lc.PreInvocation)) {
  throw new Error("hooks.json missing required lifecycle arrays");
}
const mcp = JSON.parse(fs.readFileSync(files[2], "utf8"));
const srv = mcp && mcp.mcpServers && mcp.mcpServers["dsh-memory"];
if (!srv || srv.command !== "node" || !Array.isArray(srv.args) || !fs.existsSync(srv.args[0])) {
  throw new Error("mcp_config.json invalid or points to missing server.mjs");
}
'@
$validateJs | & node - @jsonTargets
if ($LASTEXITCODE -ne 0) {
  throw "JSON validation failed after deploy"
}

Write-Host "Deployed dsh-memory plugin cleanly to $TargetDir"
