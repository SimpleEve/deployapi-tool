@echo off
REM ============================================================
REM  DeployAPI Tool - one-click STOP (force-kill dev tree)
REM  Surgical: kills ONLY this project's dev session
REM    1) the app exe + walk UP its parent chain (cargo/node/rustc)
REM       so the `cargo run` / tauri-cli parent can't respawn it
REM    2) the vite dev server on port 5173
REM    3) any node/cargo/rustc whose command line points at THIS project
REM  Stops walking at the shell (cmd/powershell), so your terminal
REM  and your OTHER node/cargo/rustc are never touched.
REM ============================================================
setlocal
echo [stop] stopping DeployAPI Tool dev processes...
for %%I in ("%~dp0..") do set "ROOT=%%~fI"

powershell -NoProfile -ExecutionPolicy Bypass -Command "$r='%ROOT%'; $all=Get-CimInstance Win32_Process -ErrorAction SilentlyContinue; $k=New-Object System.Collections.Generic.HashSet[int]; $all | Where-Object { $_.Name -eq 'deploy-newapi-tool.exe' } | ForEach-Object { [void]$k.Add([int]$_.ProcessId); $pp=$_.ParentProcessId; $d=0; while($pp -and $d -lt 6){ $p=$all | Where-Object { $_.ProcessId -eq $pp } | Select-Object -First 1; if(-not $p){break}; if('cargo.exe','rustc.exe','node.exe' -contains $p.Name){ [void]$k.Add([int]$p.ProcessId); $pp=$p.ParentProcessId; $d++ } else {break} } }; try{ (Get-NetTCPConnection -LocalPort 5173 -State Listen -ErrorAction SilentlyContinue).OwningProcess | ForEach-Object { if($_){[void]$k.Add([int]$_)} } }catch{}; $all | Where-Object { $_.Name -in 'node.exe','cargo.exe','rustc.exe' -and $_.CommandLine -like ('*'+$r+'*') } | ForEach-Object { [void]$k.Add([int]$_.ProcessId) }; $n=0; $k | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue; $n++ }; Write-Host ('[stop] killed ' + $n + ' process(es)')"

echo [stop] done.
endlocal
