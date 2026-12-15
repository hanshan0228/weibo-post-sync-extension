param(
  [switch]$Restore,
  [switch]$DryRun,
  [switch]$Interactive
)

$ErrorActionPreference = 'Stop'

if ($Interactive) {
  Write-Host '==================================================' -ForegroundColor Cyan
  Write-Host '  Chrome 调试提示横幅一键配置工具' -ForegroundColor Cyan
  Write-Host '==================================================' -ForegroundColor Cyan
  Write-Host '  [1] 开启静默调试（隐藏“已开始调试此浏览器”黄条）'
  Write-Host '  [2] 恢复默认（移除 --silent-debugger-extension-api）'
  Write-Host '  [3] 仅扫描预览（不修改任何文件）'
  Write-Host '==================================================' -ForegroundColor Cyan
  $choice = Read-Host '请输入选项 (1/2/3，直接回车默认选 1)'
  if ([string]::IsNullOrWhiteSpace($choice)) { $choice = '1' }
  switch ($choice.Trim()) {
    '1' { }
    '2' { $Restore = $true }
    '3' { $DryRun = $true }
    default {
      Write-Host '无效选项，已退出。' -ForegroundColor Yellow
      exit 0
    }
  }
  Write-Host ''
}
$flag = '--silent-debugger-extension-api'
$backupDir = Join-Path $env:LOCALAPPDATA 'WeiboSyncChromeShortcutBackup'

$searchDirs = @(
  [Environment]::GetFolderPath('Desktop'),
  (Join-Path $env:PUBLIC 'Desktop'),
  (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
  (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar')
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique

$wsh = New-Object -ComObject WScript.Shell
$matched = @()

foreach ($dir in $searchDirs) {
  $links = Get-ChildItem -Path $dir -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue
  foreach ($lnk in $links) {
    try {
      $sc = $wsh.CreateShortcut($lnk.FullName)
      if ($sc.TargetPath -and ($sc.TargetPath -match '(?i)\\chrome\.exe$')) {
        $matched += [PSCustomObject]@{
          File = $lnk.FullName
          Shortcut = $sc
        }
      }
    } catch {
      # Skip unreadable shortcuts
    }
  }
}

if ($matched.Count -eq 0) {
  Write-Host '[!] 未在桌面、开始菜单或任务栏找到 Chrome 快捷方式。' -ForegroundColor Yellow
  exit 1
}

if (-not $DryRun -and -not (Test-Path $backupDir)) {
  New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
}

$updated = 0
$skipped = 0
$failed = 0

foreach ($item in $matched) {
  $path = $item.File
  $sc = $item.Shortcut
  $curArgs = [string]$sc.Arguments
  $hasFlag = $curArgs -match '(?i)(^|\s)--silent-debugger-extension-api(\s|$)'

  if ($Restore) {
    if (-not $hasFlag) {
      Write-Host "[跳过] 未包含参数: $path" -ForegroundColor DarkGray
      $skipped++
      continue
    }
    $newArgs = ($curArgs -replace '(?i)(^|\s)--silent-debugger-extension-api(?=\s|$)', ' ').Trim()
    $newArgs = ($newArgs -replace '\s{2,}', ' ').Trim()
  } else {
    if ($hasFlag) {
      Write-Host "[已配置] $path" -ForegroundColor Cyan
      $skipped++
      continue
    }
    $newArgs = if ([string]::IsNullOrWhiteSpace($curArgs)) { $flag } else { "$($curArgs.Trim()) $flag" }
  }

  if ($DryRun) {
    Write-Host "[演练] 将修改: $path -> Arguments='$newArgs'" -ForegroundColor Yellow
    $updated++
    continue
  }

  try {
    # First-time backup into LocalAppData (keeps Desktop clean)
    $safeName = ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($path)) -replace '[/+=]', '_') + '.lnk'
    $bakPath = Join-Path $backupDir $safeName
    if (-not (Test-Path $bakPath)) {
      Copy-Item -Path $path -Destination $bakPath -Force -ErrorAction SilentlyContinue
    }

    $sc.Arguments = $newArgs
    $sc.Save()
    $actionText = if ($Restore) { '已恢复' } else { '已添加参数' }
    Write-Host "[$actionText] $path" -ForegroundColor Green
    $updated++
  } catch {
    Write-Host "[失败] 无权限修改（可右键以管理员身份运行）: $path ($($_.Exception.Message))" -ForegroundColor Red
    $failed++
  }
}

Write-Host ''
Write-Host ("处理完成：修改 {0} 个，跳过 {1} 个，失败 {2} 个。" -f $updated, $skipped, $failed) -ForegroundColor White
if (-not $Restore -and ($updated -gt 0 -or $skipped -gt 0)) {
  Write-Host '提示：请完全退出 Chrome（含右下角托盘图标）后，通过修改后的快捷方式重新打开即可生效。' -ForegroundColor Yellow
}
if ($failed -gt 0) { exit 2 }
exit 0
