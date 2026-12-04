; Clinic Signage Player — Windows 설치 프로그램 (NSIS 3, 관리자 권한 불필요, 사용자 폴더 설치)
;
; 일반 설치 : ClinicSignageSetup-x.y.z.exe            무인 설치 : /S /KEY=TV키  또는  /S /URL=https://.../player.html?key=TV키
; 자동 업데이트(플레이어가 실행) : /S /UPDATE /PID=<플레이어 PID> /NONCE=<임의값>
; 무인 제거 : "%LOCALAPPDATA%\Programs\ClinicSignagePlayer\Uninstall.exe" /S
;
; 트랜잭션 (%APPDATA%\Clinic Signage Player\updates\txn.ini, UTF-16)
;   extracting → swap_old → swap_new → verifying_files → installed   (실패: failed / restoring)
;   설치 도중 전원이 꺼지면 복구 에이전트(agent\csp-agent.js, 로그인·5분 감시 시 실행)가 이 상태와 폴더를 보고 정상 버전을 되살린다.
; 이전 버전 복구(rollback)는 에이전트가 수행한다 (플레이어 폴더 밖에서 실행되어야 하므로).
;
; 종료 코드: 0 성공 · 2 설치 실패(기존 버전 복원·재실행) · 4 복원 검증 실패 · 5 다른 설치/복구 진행 중 · 6 인자 오류

Unicode true
ManifestDPIAware true
SetCompressor /SOLID lzma
RequestExecutionLevel user

!ifndef VERSION
  !define VERSION "1.2.11"
!endif
!ifndef SRCDIR
  !define SRCDIR "..\dist\win-unpacked"
!endif
!ifndef OUTFILE
  !define OUTFILE "..\dist\ClinicSignageSetup-${VERSION}.exe"
!endif

!define APPNAME   "Clinic Signage Player"
!define EXENAME   "Clinic Signage Player.exe"
!define REGKEY    "Software\Microsoft\Windows\CurrentVersion\Uninstall\ClinicSignagePlayer"
!define RUNNAME   "ClinicSignagePlayer"
!define TASKNAME  "ClinicSignagePlayerWatchdog"
!define DATADIR   "$APPDATA\Clinic Signage Player"
!define UPD       "$APPDATA\Clinic Signage Player\updates"
!define AGENT     "$APPDATA\Clinic Signage Player\agent\csp-agent.js"

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"

Name "${APPNAME}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\ClinicSignagePlayer"
BrandingText "Clinic Signage Player ${VERSION}"

VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=1042 "ProductName" "${APPNAME}"
VIAddVersionKey /LANG=1042 "FileDescription" "${APPNAME} 설치"
VIAddVersionKey /LANG=1042 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1042 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=1042 "CompanyName" "dasaft"
VIAddVersionKey /LANG=1042 "LegalCopyright" "dasaft"

!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXENAME}"
!define MUI_FINISHPAGE_RUN_TEXT "지금 플레이어 실행"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Korean"

Var ArgUrl
Var ArgKey
Var ArgPid
Var ArgNonce
Var ModeUpdate
Var LogHandle
Var Autostart
Var LockHandle
Var LockNonce
Var LockPid

; ---------------------------------------------------------------- 공용 함수
!macro Log text
  FileWriteUTF16LE $LogHandle "[${VERSION}] ${text}$\r$\n"
!macroend

; UTF-16 key=value 파일 쓰기: $R0=파일, $R1=내용(줄바꿈 $\r$\n 포함)
Function WriteKv
  FileOpen $R9 "$R0.nsis.tmp" w
  FileWriteWord $R9 0xFEFF
  FileWriteUTF16LE $R9 "$R1"
  FileClose $R9
  Delete "$R0"
  Rename "$R0.nsis.tmp" "$R0"
FunctionEnd

; UTF-16 key=value 파일 읽기: $R0=파일, $R1=키 → $R2=값 (없으면 "")
Function ReadKv
  StrCpy $R2 ""
  ClearErrors
  FileOpen $R9 "$R0" r
  ${If} ${Errors}
    Return
  ${EndIf}
  FileReadWord $R9 $R8
  StrLen $R7 "$R1="
  ${Do}
    ClearErrors
    FileReadUTF16LE $R9 $R6
    ${If} ${Errors}
      ${Break}
    ${EndIf}
    StrCpy $R5 $R6 $R7
    ${If} $R5 == "$R1="
      StrCpy $R2 $R6 "" $R7
      ; 줄 끝 CR/LF 제거
      ${Do}
        StrCpy $R5 $R2 1 -1
        ${If} $R5 != "$\n"
        ${AndIf} $R5 != "$\r"
          ${Break}
        ${EndIf}
        StrCpy $R2 $R2 -1
      ${Loop}
      ${Break}
    ${EndIf}
  ${Loop}
  FileClose $R9
FunctionEnd

; 트랜잭션 상태 기록: $R3 = 상태, $R4 = 결과
Function TxnWrite
  StrCpy $R0 "${UPD}\txn.ini"
  StrCpy $R1 "state=$R3$\r$\ntarget=${VERSION}$\r$\nresult=$R4$\r$\ninst=$INSTDIR$\r$\nby=installer$\r$\n"
  Call WriteKv
FunctionEnd

; PID($R0) 프로세스가 살아 있는지 → $R1 = 1/0
Function PidAlive
  StrCpy $R1 0
  ${If} $R0 != ""
  ${AndIf} $R0 != "0"
    nsExec::ExecToStack 'tasklist /FI "PID eq $R0" /NH /FO CSV'
    Pop $R2
    Pop $R2
    StrCpy $R2 $R2 1
    ${If} $R2 == '"'
      StrCpy $R1 1
    ${EndIf}
  ${EndIf}
FunctionEnd

!macro KillApp
  nsExec::Exec 'taskkill /F /T /IM "${EXENAME}"'
  Pop $0
  Sleep 800
!macroend

Function WaitForApp
  ${If} $ArgPid != ""
    StrCpy $R5 0
    ${Do}
      StrCpy $R0 $ArgPid
      Call PidAlive
      ${If} $R1 != 1
        ${Break}
      ${EndIf}
      IntOp $R5 $R5 + 1
      ${If} $R5 >= 30
        ${Break}
      ${EndIf}
      Sleep 1000
    ${Loop}
  ${EndIf}
  !insertmacro KillApp
FunctionEnd

; 폴더 이름 변경 재시도(잠금 해제 대기): $R8 → $R9, 결과 $R7 = 1/0
Function RenameRetry
  StrCpy $R7 0
  StrCpy $R6 0
  ${Do}
    ClearErrors
    Rename "$R8" "$R9"
    ${IfNot} ${Errors}
      StrCpy $R7 1
      ${Break}
    ${EndIf}
    IntOp $R6 $R6 + 1
    ${If} $R6 >= 10
      ${Break}
    ${EndIf}
    !insertmacro KillApp
    Sleep 1500
  ${Loop}
FunctionEnd

; 폴더($R8)가 실행 가능한 완전한 설치인지 → $R7 = 1/0. $R6 = 1 이면 설치 완료 표시도 요구
Function DirOk
  StrCpy $R7 0
  ${If} ${FileExists} "$R8\${EXENAME}"
  ${AndIf} ${FileExists} "$R8\resources\app.asar"
  ${AndIf} ${FileExists} "$R8\ffmpeg.dll"
  ${AndIf} ${FileExists} "$R8\icudtl.dat"
  ${AndIf} ${FileExists} "$R8\resources.pak"
  ${AndIf} ${FileExists} "$R8\libEGL.dll"
  ${AndIf} ${FileExists} "$R8\libGLESv2.dll"
  ${AndIf} ${FileExists} "$R8\v8_context_snapshot.bin"
    ${If} $R6 == 1
      ${If} ${FileExists} "$R8\.csp-complete"
      ${AndIf} ${FileExists} "$R8\csp-install-files.ini"
        StrCpy $R7 1
      ${EndIf}
    ${Else}
      StrCpy $R7 1
    ${EndIf}
  ${EndIf}
FunctionEnd

Function LaunchApp
  ; $R4 = 추가 인자
  Exec '"$INSTDIR\${EXENAME}" $R4'
FunctionEnd

Function ReleaseLock
  StrCpy $R0 "${UPD}\installer.lock"
  StrCpy $R1 "nonce"
  Call ReadKv
  ${If} $R2 == $LockNonce
    Delete "${UPD}\installer.lock"
  ${EndIf}
FunctionEnd

; 실패: 새 파일 정리, 기존 버전 확인 후 재실행, 종료 코드 반환
!macro FailAndRestore reason code
  !insertmacro Log "FAILED ${reason}"
  StrCpy $R3 "failed"
  StrCpy $R4 "${reason}"
  Call TxnWrite
  SetOutPath "$TEMP"
  ; Preserve recovery candidates for the independent agent.
  StrCpy $R8 "$INSTDIR"
  StrCpy $R6 0
  Call DirOk
  ${If} $R7 == 1
    StrCpy $R4 "--update-failed=${reason}"
    Call LaunchApp
    SetErrorLevel ${code}
  ${Else}
    !insertmacro Log "RESTORE VERIFY FAILED (agent will retry at next logon/watch)"
    StrCpy $R3 "failed"
    StrCpy $R4 "restore_verify_failed"
    Call TxnWrite
    SetErrorLevel 4
  ${EndIf}
  Call ReleaseLock
  FileClose $LogHandle
  ${IfNot} ${Silent}
    MessageBox MB_ICONSTOP "설치하지 못했습니다 (${reason}). 기존 버전을 그대로 사용합니다."
  ${EndIf}
  Quit
!macroend

Function .onInit
  ${GetParameters} $R0
  StrCpy $ModeUpdate 0
  ClearErrors
  ${GetOptions} $R0 "/URL=" $ArgUrl
  ClearErrors
  ${GetOptions} $R0 "/KEY=" $ArgKey
  ClearErrors
  ${GetOptions} $R0 "/PID=" $ArgPid
  ClearErrors
  ${GetOptions} $R0 "/NONCE=" $ArgNonce
  ClearErrors
  ${GetOptions} $R0 "/UPDATE" $R1
  ${IfNot} ${Errors}
    StrCpy $ModeUpdate 1
  ${EndIf}
  ClearErrors
  ${GetOptions} $R0 "/ROLLBACK" $R1
  ${IfNot} ${Errors}
    ; 1.2.3부터 복구는 에이전트가 수행한다
    SetErrorLevel 6
    Quit
  ${EndIf}
  ; 동시 실행 방지 (같은 사용자 세션)
  System::Call 'kernel32::CreateMutexW(p 0, i 1, w "Local\ClinicSignagePlayerSetup") p .r1 ?e'
  Pop $R2
  ${If} $R2 == 183
    ${IfNot} ${Silent}
      MessageBox MB_ICONEXCLAMATION "다른 설치 또는 업데이트가 진행 중입니다."
    ${EndIf}
    SetErrorLevel 5
    Quit
  ${EndIf}
FunctionEnd

Section "Install"
  SetShellVarContext current
  CreateDirectory "${UPD}"
  CreateDirectory "${DATADIR}\agent"
  ; 설치 로그 회전 (512KB)
  ${GetSize} "${UPD}" "/M=install.log /S=0K /G=0" $0 $1 $2
  ${If} $0 > 512
    Delete "${UPD}\install.log.1"
    Rename "${UPD}\install.log" "${UPD}\install.log.1"
  ${EndIf}
  FileOpen $LogHandle "${UPD}\install.log" a
  FileSeek $LogHandle 0 END $0
  ${If} $0 == 0
    FileWriteWord $LogHandle 0xFEFF
  ${EndIf}
  !insertmacro Log "start update=$ModeUpdate pid=$ArgPid dir=$INSTDIR"

  ; Atomically reserve the same lock file used by the recovery agent. A dead lock
  ; is reclaimed by the agent on its next watch/logon; never remove a lock here.
  System::Call 'kernel32::GetCurrentProcessId() i .r0'
  StrCpy $LockPid $0
  System::Call 'kernel32::GetTickCount() i .r1'
  StrCpy $LockNonce "$LockPid-$1"
  System::Call 'kernel32::CreateFileW(w "${UPD}\installer.lock", i 0x40000000, i 0, p 0, i 1, i 0x80, p 0) p .r2'
  StrCpy $LockHandle $2
  ${If} $LockHandle == -1
    !insertmacro Log "busy: shared lock exists (agent will reclaim a stale lock)"
    FileClose $LogHandle
    SetErrorLevel 5
    Quit
  ${EndIf}
  System::Call 'kernel32::CloseHandle(p $LockHandle)'
  ; Keep the reserved pathname in place: WriteKv would briefly remove it.
  ClearErrors
  FileOpen $R9 "${UPD}\installer.lock" w
  ${If} ${Errors}
    FileClose $LogHandle
    SetErrorLevel 5
    Quit
  ${EndIf}
  FileWriteWord $R9 0xFEFF
  FileWriteUTF16LE $R9 "owner=installer$\r$\npid=$LockPid$\r$\nnonce=$LockNonce$\r$\n"
  FileClose $R9
  StrCpy $R0 "${UPD}\installer.lock"
  StrCpy $R1 "nonce"
  Call ReadKv
  ${If} $R2 != $LockNonce
    FileClose $LogHandle
    SetErrorLevel 5
    Quit
  ${EndIf}
  StrCpy $0 $LockPid
  ; 플레이어에게 "설치 프로그램이 실제로 시작됨"을 알린다 → 이때부터 플레이어가 종료한다
  StrCpy $R0 "${UPD}\installer.started"
  StrCpy $R1 "nonce=$ArgNonce$\r$\nmode=install$\r$\npid=$0$\r$\n"
  Call WriteKv

  ; 자동 실행 설정 유지 (agent.ini 의 autostart)
  StrCpy $R0 "${DATADIR}\agent\agent.ini"
  StrCpy $R1 "autostart"
  Call ReadKv
  StrCpy $Autostart $R2
  ${If} $Autostart == ""
    StrCpy $Autostart 1
  ${EndIf}

  Call WaitForApp

  ; 1) 새 폴더에 풀기
  StrCpy $R3 "extracting"
  StrCpy $R4 ""
  Call TxnWrite
  RMDir /r "$INSTDIR.new"
  ClearErrors
  SetOutPath "$INSTDIR.new"
  File /r "${SRCDIR}\*.*"
  File "icon.ico"
  WriteUninstaller "$INSTDIR.new\Uninstall.exe"
  ${If} ${Errors}
    !insertmacro FailAndRestore "extract" 2
  ${EndIf}
  FileOpen $R9 "$INSTDIR.new\.csp-complete" w
  FileWrite $R9 "version=${VERSION}$\r$\n"
  FileClose $R9
  SetOutPath "$TEMP"
  StrCpy $R8 "$INSTDIR.new"
  StrCpy $R6 1
  Call DirOk
  ${If} $R7 != 1
    !insertmacro FailAndRestore "extract_incomplete" 2
  ${EndIf}

  ; 2) 기존 폴더 → .prev (그 전 .prev 는 .prev.old 로 잠시 보관)
  StrCpy $R3 "swap_old"
  StrCpy $R4 ""
  Call TxnWrite
  RMDir /r "$INSTDIR.prev.old"
  ${If} ${FileExists} "$INSTDIR.prev\*.*"
    StrCpy $R8 "$INSTDIR.prev"
    StrCpy $R9 "$INSTDIR.prev.old"
    Call RenameRetry
    ${If} $R7 != 1
      !insertmacro FailAndRestore "prev_locked" 2
    ${EndIf}
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\*.*"
    StrCpy $R8 "$INSTDIR"
    StrCpy $R9 "$INSTDIR.prev"
    Call RenameRetry
    ${If} $R7 != 1
      ${If} ${FileExists} "$INSTDIR.prev.old\*.*"
        Rename "$INSTDIR.prev.old" "$INSTDIR.prev"
      ${EndIf}
      !insertmacro FailAndRestore "swap_current_locked" 2
    ${EndIf}
  ${EndIf}

  ; 3) 새 폴더 → 설치 폴더
  StrCpy $R3 "swap_new"
  Call TxnWrite
  StrCpy $R8 "$INSTDIR.new"
  StrCpy $R9 "$INSTDIR"
  Call RenameRetry
  StrCpy $R8 "$INSTDIR"
  StrCpy $R6 1
  ${If} $R7 == 1
    Call DirOk
  ${EndIf}
  ${If} $R7 != 1
    ; 원복: 깨진 새 폴더를 치우고 이전 버전을 되돌린 뒤 검증
    StrCpy $R3 "restoring"
    Call TxnWrite
    ${If} ${FileExists} "$INSTDIR\*.*"
      RMDir /r "$INSTDIR.failed"
      Rename "$INSTDIR" "$INSTDIR.failed"
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR.prev\*.*"
      StrCpy $R8 "$INSTDIR.prev"
      StrCpy $R9 "$INSTDIR"
      Call RenameRetry
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR.prev.old\*.*"
      Rename "$INSTDIR.prev.old" "$INSTDIR.prev"
    ${EndIf}
    !insertmacro FailAndRestore "swap_new" 2
  ${EndIf}

  ; 4) 검증 완료 → 정리
  StrCpy $R3 "verifying_files"
  Call TxnWrite
  ; Keep previous recovery candidates until actual playback is verified.
  !insertmacro Log "files swapped"

  CreateDirectory "$SMPROGRAMS\${APPNAME}"
  CreateShortcut "$SMPROGRAMS\${APPNAME}\${APPNAME}.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\icon.ico" 0
  CreateShortcut "$SMPROGRAMS\${APPNAME}\플레이어 설정 초기화.lnk" "$INSTDIR\${EXENAME}" "--reset" "$INSTDIR\icon.ico" 0
  CreateShortcut "$SMPROGRAMS\${APPNAME}\제거.lnk" "$INSTDIR\Uninstall.exe"

  ; 복구 에이전트 (프로그램 폴더 밖) + 설정
  SetOverwrite on
  SetOutPath "${DATADIR}\agent"
  File "..\src\agent\csp-agent.js"
  SetOutPath "$TEMP"
  StrCpy $R0 "${DATADIR}\agent\agent.ini"
  StrCpy $R1 "instdir=$INSTDIR$\r$\nautostart=$Autostart$\r$\n"
  Call WriteKv

  ${If} $ModeUpdate != 1
    CreateShortcut "$DESKTOP\${APPNAME}.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\icon.ico" 0
    ; 로그인 시: 복구 에이전트 → 플레이어
    ${If} $Autostart == 1
      WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${RUNNAME}" 'wscript.exe //B //Nologo "${AGENT}" logon'
    ${EndIf}
  ${EndIf}

  WriteRegStr HKCU "${REGKEY}" "DisplayName" "${APPNAME}"
  WriteRegStr HKCU "${REGKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${REGKEY}" "Publisher" "dasaft"
  WriteRegStr HKCU "${REGKEY}" "DisplayIcon" "$INSTDIR\icon.ico"
  WriteRegStr HKCU "${REGKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${REGKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${REGKEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${REGKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${REGKEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${REGKEY}" "EstimatedSize" "$0"

  StrCpy $R3 "installed"
  StrCpy $R4 "ok"
  Call TxnWrite
  Delete "${DATADIR}\stopped.flag"
  Delete "${UPD}\installer.started"
  Call ReleaseLock
  !insertmacro Log "install ok"
  FileClose $LogHandle

  ${If} $ModeUpdate == 1
    StrCpy $R4 "--post-update"
    Call LaunchApp
  ${ElseIf} $ArgUrl != ""
    Exec '"$INSTDIR\${EXENAME}" "--player-url=$ArgUrl"'
  ${ElseIf} $ArgKey != ""
    Exec '"$INSTDIR\${EXENAME}" "--key=$ArgKey"'
  ${ElseIf} ${Silent}
    StrCpy $R4 ""
    Call LaunchApp
  ${EndIf}
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  !insertmacro KillApp
  nsExec::Exec 'schtasks /Delete /TN "${TASKNAME}" /F'
  Pop $0
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${RUNNAME}"
  DeleteRegKey HKCU "${REGKEY}"
  Delete "$DESKTOP\${APPNAME}.lnk"
  RMDir /r "$SMPROGRAMS\${APPNAME}"
  SetOutPath "$TEMP"
  RMDir /r "$INSTDIR.prev"
  RMDir /r "$INSTDIR.prev.old"
  RMDir /r "$INSTDIR.new"
  RMDir /r "$INSTDIR.failed"
  RMDir /r "$INSTDIR"
  RMDir /r "${DATADIR}\agent"
  Delete "${DATADIR}\watchdog.vbs"
  Delete "${DATADIR}\watchdog-task.xml"
  Delete "${UPD}\installer.lock"
  ; 송출 설정·TV 연결 정보·영상 캐시(%APPDATA%\Clinic Signage Player)는 재설치를 위해 남겨 둔다.
SectionEnd
