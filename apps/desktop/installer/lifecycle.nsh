Var InstallerProgressWindow
; 1 when customInit turned an application-started silent update into a visible one that launches the new version.
Var InstallerRelaunch

Function InstallerGuiInit
    HideWindow
    System::Call 'user32::SetWindowLongW(p $HWNDPARENT, i -16, i 0x800A0000)'
    System::Call 'user32::GetDC(p $HWNDPARENT) p.r0'
    System::Call 'gdi32::GetDeviceCaps(p r0, i 88) i.s'
    Pop $InstallerDpi
    System::Call 'user32::ReleaseDC(p $HWNDPARENT, p r0)'
    System::Call 'kernel32::MulDiv(i 600, i $InstallerDpi, i 96) i.s'
    Pop $InstallerSize
    System::Call 'user32::GetSystemMetrics(i 0) i.r0'
    System::Call 'user32::GetSystemMetrics(i 1) i.r1'
    IntOp $0 $0 - $InstallerSize
    IntOp $0 $0 / 2
    IntOp $1 $1 - $InstallerSize
    IntOp $1 $1 / 2
    System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i r0, i r1, i $InstallerSize, i $InstallerSize, i 0x34)'
    System::Call '$PLUGINSDIR\window-frame.dll::InstallerApplyFrame(p $HWNDPARENT) i.r0 ?c'
    ${If} $0 < 0
        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)"
        SetErrorLevel 2
        Quit
    ${EndIf}
    GetDlgItem $0 $HWNDPARENT 1
    ShowWindow $0 0
    GetDlgItem $0 $HWNDPARENT 2
    ShowWindow $0 0
    GetDlgItem $0 $HWNDPARENT 3
    ShowWindow $0 0
    GetDlgItem $0 $HWNDPARENT 1028
    ShowWindow $0 0
    GetDlgItem $0 $HWNDPARENT 1256
    ShowWindow $0 0
FunctionEnd

Function InstallerWelcome
    ${If} ${isUpdated}
        Abort
    ${EndIf}
    StrCpy $InstallerPhase "welcome"
    Call InstallerCreate
FunctionEnd

Function InstallerBeforeInstall
    SetAutoClose true
    Call InstallerPreflight
    ${If} $InstallerError != ""
        MessageBox MB_OK|MB_ICONEXCLAMATION "$InstallerError" /SD IDOK
        SetErrorLevel 2
        Quit
    ${EndIf}
    Call InstallerCheckAppRunning
FunctionEnd

Function InstallerProgressShow
    StrCpy $InstallerPhase "installing"
    ; Only the stock worker executes installation; this overlay runs on the UI thread.
    ShowWindow $mui.InstFilesPage 0
    StrCpy $0 0
    StrCpy $1 "$PLUGINSDIR\brand-2x.bmp"
    ${If} $InstallerTheme == "dark"
        StrCpy $0 1
        StrCpy $1 "$PLUGINSDIR\brand-dark-2x.bmp"
    ${EndIf}
    System::Call '$PLUGINSDIR\window-frame.dll::InstallerShowProgress(p $HWNDPARENT, p $mui.InstFilesPage.ProgressBar, i r0, i $InstallerDpi, i $InstallerControlHover, i $InstallerControlPressed, w r1, w "$(INSTALLER_NATIVE_PROGRESS)", w "$(INSTALLER_PROGRESS_EXTRACT)", w "$(INSTALLER_PROGRESS_COPY)", w "$(INSTALLER_PROGRESS_REGISTER)", w "$(INSTALLER_PROGRESS_CLEAN)") p.s ?c'
    Pop $InstallerProgressWindow
    ${If} $InstallerProgressWindow == 0
        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)"
        SetErrorLevel 2
        Quit
    ${EndIf}
    System::Call 'user32::SetPropW(p $HWNDPARENT, w "HarnessInstaller.Ready", p 1)'
    ShowWindow $HWNDPARENT 5
FunctionEnd

Function .onInstFailed
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_FAILED)" /SD IDOK
    SetErrorLevel 2
    Quit
FunctionEnd

Function InstallerProgressLeave
    IfAbort failed
    ${If} $InstallerPhase == "installing"
        ; VibeDev fork (FORK-DELTA, app-started update relaunch): an update the application started skips the finish
        ; choice and starts the updated application through the user's shell (InstallerRelaunchUpdated).
        ${If} $InstallerRelaunch == 1
            Call InstallerRelaunchUpdated
            Pop $0
            ${If} $0 == 1
                System::Call 'user32::DestroyWindow(p $InstallerProgressWindow)'
                StrCpy $InstallerPhase "success"
                ; InstFiles is the last page: leaving it ends the installer normally.
                Return
            ${EndIf}
        ${EndIf}
        System::Call '$PLUGINSDIR\window-frame.dll::InstallerFinishProgress(p $InstallerProgressWindow, w "$(INSTALLER_FINISH)", w "$(INSTALLER_LAUNCH)") i.r0 ?c'
        ${If} $0 == 0
            MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)"
            SetErrorLevel 2
            Quit
        ${EndIf}
        StrCpy $InstallerPhase "success"
        ${If} $InstallerRelaunch == 1
            ; The relaunch failed: the finish choice offers the launch again.
            MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_LAUNCH_FAILED)"
        ${EndIf}
        Abort
    ${EndIf}
    System::Call '$PLUGINSDIR\window-frame.dll::InstallerTakeFinishChoice(p $InstallerProgressWindow) i.r0 ?c'
    ${If} $0 < 0
        Abort
    ${EndIf}
    Call InstallerFinishLeave
    Return
failed:
    ; NSIS owns installation failure and its exit code.
FunctionEnd

; Start the updated application through the user's shell, as a manual start does, so it does not inherit the
; environment of the application that started this update; a direct start is the fallback. The outcome is written
; to update-relaunch.log for diagnosis. Pushes 1 when a start was issued, otherwise 0.
Function InstallerRelaunchUpdated
    Push $0
    Push $1
    Push $2
    HideWindow
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
    StrCpy $1 "shell:$0"
    StrCpy $2 1
    ${If} $0 != "ok"
    ${AndIf} $0 != "fallback"
        ClearErrors
        Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --updated'
        ${If} ${Errors}
            StrCpy $1 "$1 exec:error"
            StrCpy $2 0
        ${Else}
            StrCpy $1 "$1 exec:ok"
        ${EndIf}
    ${EndIf}
    CreateDirectory "${DSH_INSTALLER_LOG_DIR}"
    ClearErrors
    FileOpen $0 "${DSH_INSTALLER_LOG_DIR}\update-relaunch.log" w
    ${IfNot} ${Errors}
        FileWrite $0 "result=$1$\r$\nlink=$launchLink$\r$\n"
        FileClose $0
    ${EndIf}
    StrCpy $0 $2
    Pop $2
    Pop $1
    Exch $0
FunctionEnd
