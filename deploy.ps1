# 一鍵部署後端（PowerShell 版，跟 deploy.sh 做的事完全一樣）
#
# 為什麼要有這一份：deploy.sh 是 sh 腳本，Windows 上一定要開 Git Bash 才能跑。
# 這一份用 PowerShell 原生寫，右鍵「用 PowerShell 執行」就能動，少裝一套東西。
# 兩份擇一使用即可，維護時記得兩邊要一起改。
#
# 用法：
#   .\deploy.ps1 "這次改了什麼"
# 如果被執行原則擋下來（紅字 about_Execution_Policies），改用：
#   powershell -ExecutionPolicy Bypass -File .\deploy.ps1 "這次改了什麼"

param(
  [string]$Description = "手動部署"
)

# 這裡刻意不是 "Stop"。clasp 跟 node 會把進度/警告訊息寫到 stderr，而 PowerShell 在
# ErrorActionPreference=Stop 之下會把「原生程式寫了 stderr」當成終止錯誤——結果是指令
# 明明成功了，腳本卻中斷（實際踩過：git fetch 印出正常的 From https://... 就被當成錯誤）。
# 原生程式的成敗一律看 $LASTEXITCODE，那才是真正的結束代碼。
$ErrorActionPreference = "Continue"

# 一定要指定部署ID。不帶 -i 的 clasp create-deployment 會產生全新的部署、拿到不同的
# /exec 網址，等於倉庫所有裝置瞬間連不上後端。這個ID就是目前 /exec 網址裡的那一段。
$DeploymentId = "AKfycbxdzii_g-Dv59KDLIiWa2B7adWyv_JuLoBQBfP42INKYv7L6kOFtN7vseYFwHsa1RJG"
$ExecUrl = "https://script.google.com/macros/s/$DeploymentId/exec"

# 先確認該有的工具都在，不然錯誤訊息會很難懂
foreach ($cmd in @("node", "clasp")) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    Write-Host "找不到 $cmd。" -ForegroundColor Red
    if ($cmd -eq "node") { Write-Host "  請先安裝 Node.js LTS：https://nodejs.org（安裝時要勾選加入 PATH）" }
    else { Write-Host "  請先執行：npm install -g @google/clasp　然後 clasp login" }
    exit 1
  }
}

if (-not (Test-Path "Code.gs")) {
  Write-Host "這個資料夾裡沒有 Code.gs，請先切換到專案資料夾再執行。" -ForegroundColor Red
  exit 1
}

# 部署前先擋一次語法錯誤，不要把壞掉的程式碼推上正式環境
Copy-Item Code.gs Code_check.js -Force
node --check Code_check.js
$syntaxOk = ($LASTEXITCODE -eq 0)
Remove-Item Code_check.js -Force
if (-not $syntaxOk) {
  Write-Host "Code.gs 有語法錯誤，已中止部署。" -ForegroundColor Red
  exit 1
}

$versionLine = Select-String -Path Code.gs -Pattern "BACKEND_VERSION = '([^']*)'" | Select-Object -First 1
if (-not $versionLine) {
  Write-Host "在 Code.gs 裡找不到 BACKEND_VERSION，已中止。" -ForegroundColor Red
  exit 1
}
$Version = $versionLine.Matches[0].Groups[1].Value
Write-Host "準備部署版本：$Version"

# 版本數上限 200：每部署一次就多一個版本。滿了的話 clasp push 會成功、update-deployment 會失敗，
# 結果是「排程已經跑新程式碼、網頁 /exec 還是舊版」的半套狀態（11/24、11/30 都踩到）。
# 所以推之前先數，滿了就整個停下來，什麼都不動。數不出來（clasp 輸出格式變了）就照舊往下做。
$ScriptId = ""
try { $ScriptId = (Get-Content .clasp.json -Raw | ConvertFrom-Json).scriptId } catch {}
$EditorUrl = "https://script.google.com/home/projects/$ScriptId/edit"
function Show-VersionHelp {
  Write-Host "  處理方式（約 5 分鐘）："
  Write-Host "   1. 開 Apps Script 編輯器：$EditorUrl"
  Write-Host "   2. 左邊欄找「專案記錄」（圖示是「時鐘＋逆時針箭頭」；不是長得像鬧鐘的「觸發條件」）"
  Write-Host "   3. 點最舊的一個版本 → 上方按「刪除這個版本」（垃圾桶）。一次刪一個，刪 20～30 個"
  Write-Host "      （網頁正在用的那個版本刪不掉，從最舊的刪就不會碰到）"
  Write-Host "   4. 刪完再跑一次一鍵部署"
}
$versionsOut = (clasp versions 2>&1 | Out-String)
$versionCount = -1
$m = [regex]::Match($versionsOut, '(\d+)\s+[Vv]ersions?')
if ($m.Success) { $versionCount = [int]$m.Groups[1].Value }
else {
  $lines = ($versionsOut -split "`n") | Where-Object { $_ -match '^\s*\d+\s+-' }
  if ($lines) { $versionCount = @($lines).Count }
}
if ($versionCount -ge 0) { Write-Host "目前版本數：$versionCount / 200" }
if ($versionCount -ge 200) {
  Write-Host "Apps Script 版本數已經 200 個（上限），這次部署會失敗，所以先停下來，程式碼也還沒推。" -ForegroundColor Red
  Show-VersionHelp
  exit 1
}
if ($versionCount -ge 190) {
  Write-Host "提醒：版本數快滿了（$versionCount / 200），有空先刪 20～30 個舊版本。" -ForegroundColor Yellow
}

clasp push -f
if ($LASTEXITCODE -ne 0) { Write-Host "clasp push 失敗。" -ForegroundColor Red; exit 1 }

clasp update-deployment $DeploymentId -d $Description
if ($LASTEXITCODE -ne 0) {
  Write-Host "clasp update-deployment 失敗。" -ForegroundColor Red
  Write-Host "  最常見原因：Apps Script 專案版本數已達 200 上限（這個專案踩過）。"
  Show-VersionHelp
  Write-Host "  （程式碼已經推上去了，但網頁 /exec 還是舊版；排程會先跑新程式碼。）"
  exit 1
}

# 這裡一定要等到「doPost」也更新才算部署完成，不能只看 doGet 回報的版本號。
# 實際踩過好幾次：doGet 已經回報新版本了，但 doPost（執行函式的入口）還在跑舊程式碼，
# 於是「部署完馬上執行一次性函式」就會用到舊邏輯——症狀是函式找不到、或是寫出上一版的
# 內容，而且不會有任何錯誤訊息，很難察覺。所以改成直接戳 doPost 確認它回報的版本也對上。
Write-Host "等待部署傳播（doGet 與 doPost 都要更新）..."
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Seconds 4
  try {
    $res = Invoke-RestMethod -Uri $ExecUrl -Method Post -ContentType "application/json" `
                             -Body '{"action":"__versioncheck__"}' -TimeoutSec 30
    if ($res.version -eq $Version) {
      Write-Host "  doPost 已更新：$Version" -ForegroundColor Green
      exit 0
    }
  } catch {
    # 部署傳播中偶爾會連不上或回非JSON，屬正常現象，繼續等下一輪
  }
}

Write-Host "  警告：等了 80 秒 doPost 仍未回報 $Version，執行一次性函式前請再確認一次" -ForegroundColor Yellow
exit 1
