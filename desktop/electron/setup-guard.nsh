!include "WordFunc.nsh"

; Never replace an MSI-managed installation with NSIS. No user-data operations.
!macro customInit
  EnumRegKey $0 HKCU "Software\PaperEcho\Installer\Packages" 0
  ${If} $0 != ""
    MessageBox MB_OK|MB_ICONSTOP "An MSI-managed PaperEcho installation exists. Back up your data and uninstall the MSI manually before using this installer. No changes have been made."
    Abort
  ${EndIf}
  ; The published Setup.exe owns a per-user install. An HKLM owner might
  ; be a different installer or scope, so do not create a second install.
  ClearErrors
  ReadRegStr $R0 HKLM "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${If} $R0 != ""
    SetErrorLevel 2
    MessageBox MB_OK|MB_ICONSTOP "An all-users PaperEcho installation was detected. Use its original installation scope or verify a migration before running this per-user setup." /SD IDOK
    Quit
  ${EndIf}
  ClearErrors
  ReadRegStr $R1 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${If} $R1 != ""
    ReadRegStr $R2 HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
    ${If} $R2 == ""
      SetErrorLevel 2
      MessageBox MB_OK|MB_ICONSTOP "The installed PaperEcho version could not be verified. Verify the existing installation before continuing." /SD IDOK
      Quit
    ${EndIf}
    ${VersionCompare} "$R2" "${VERSION}" $R3
    ${If} $R3 == 1
      SetErrorLevel 2
      MessageBox MB_OK|MB_ICONSTOP "A newer PaperEcho version is installed. This installer cannot downgrade it." /SD IDOK
      Quit
    ${EndIf}
  ${EndIf}
!macroend

!macro customCheckAppRunning
  ; Override electron-builder's default process check, which can invoke
  ; Windows PowerShell 5.1 and forcibly terminate matching processes.
  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
  ${nsProcess::Unload}
  ${If} $R0 != 603
    SetErrorLevel 2
    MessageBox MB_OK|MB_ICONSTOP "Close PaperEcho and allow its tasks to finish before continuing. Setup has not stopped any process." /SD IDOK
    Quit
  ${EndIf}

  ; Preserve the registered custom location for an existing per-user install.
  ClearErrors
  ReadRegStr $R1 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${If} $R1 != ""
    GetFullPathName $R2 "$R1"
    GetFullPathName $R3 "$INSTDIR"
    ${If} $R2 != $R3
      SetErrorLevel 2
      MessageBox MB_OK|MB_ICONSTOP "Select the existing PaperEcho installation directory before retrying setup." /SD IDOK
      Quit
    ${EndIf}
  ${EndIf}
!macroend

; Upgrades keep the task; the next normal launch repairs its path/definition.
!macro customUnInstall
  ${IfNot} ${isUpdated}
    ClearErrors
    ExecWait '"$INSTDIR\PaperEcho.exe" --headless --schedule-remove-installation' $0
    ${If} ${Errors}
    ${OrIf} $0 != 0
      MessageBox MB_OK|MB_ICONSTOP "PaperEcho could not confirm removal of its scheduled tasks. Close any running PaperEcho task and retry uninstall. Your data has not been removed."
      Abort
    ${EndIf}
  ${EndIf}
!macroend
