; 桌面快捷方式由用户在完成页选择。Tauri 的静默、被动安装会跳过这一页。
!define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED
Var FhvNoShortcutMode
Var FhvPreviousLocation

; “先卸载旧版”会先移除注册项，但原地运行的卸载器可能仍在原路径。
; 在向导出现前记录本次安装的原目录，不信任上次卸载后保留的目录偏好。
!define MUI_CUSTOMFUNCTION_GUIINIT FhvRememberInstall
Function FhvRememberInstall
  ReadRegStr $FhvPreviousLocation SHCTX "Software\Microsoft\Windows\CurrentVersion\Uninstall\$(^Name)" "InstallLocation"
FunctionEnd

; 钩子在 MUI_LANGUAGE 之前载入，使用 NSIS 语言文件中的语言 ID。
LangString FhvConflict 1033 "Files in this folder would be overwritten. Choose another folder."
LangString FhvConflict 2052 "此目录中已有同名文件，请选择其他安装目录。"
LangString FhvConflict 1028 "此資料夾中已有同名檔案，請選擇其他安裝資料夾。"
LangString FhvConflict 1041 "同名のファイルがあります。別のフォルダーを選択してください。"
LangString FhvConflict 1042 "같은 이름의 파일이 있습니다. 다른 폴더를 선택하세요."
LangString FhvConflict 1031 "Dateien würden überschrieben. Wählen Sie einen anderen Ordner."
LangString FhvConflict 1036 "Des fichiers seraient écrasés. Choisissez un autre dossier."
LangString FhvConflict 1040 "Alcuni file verrebbero sovrascritti. Scegli un'altra cartella."
LangString FhvConflict 1046 "Alguns arquivos seriam substituídos. Escolha outra pasta."
LangString FhvConflict 1049 "Файлы в этой папке будут перезаписаны. Выберите другую папку."
LangString FhvConflict 1034 "Se sobrescribirían archivos. Elige otra carpeta."

!macro NSIS_HOOK_PREINSTALL
  ; 只有本产品已注册的安装路径允许覆盖。保护便携目录和其他软件的卸载器。
  ReadRegStr $R9 SHCTX "${UNINSTKEY}" "InstallLocation"
  ${If} $R9 != '"$INSTDIR"'
  ${AndIf} $FhvPreviousLocation != '"$INSTDIR"'
    ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    ${OrIf} ${FileExists} "$INSTDIR\plugins\Canon.dll"
    ${OrIf} ${FileExists} "$INSTDIR\使用说明.md"
    ${OrIf} ${FileExists} "$INSTDIR\LICENSE"
    ${OrIf} ${FileExists} "$INSTDIR\THIRD_PARTY_NOTICES.txt"
    ${OrIf} ${FileExists} "$INSTDIR\uninstall.exe"
      MessageBox MB_OK|MB_ICONSTOP "$(FhvConflict)" /SD IDOK
      Abort "$(FhvConflict)"
    ${EndIf}
  ${EndIf}
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    StrCpy $FhvNoShortcutMode $NoShortcutMode
    StrCpy $NoShortcutMode 1
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; 安装按系统语言自动选择，后续卸载和升级也沿用该语言。
  WriteRegStr HKCU "${MANUPRODUCTKEY}" "Installer Language" "$LANGUAGE"
  ; 恢复 /NS 和更新模式的原有语义，仅补建开始菜单入口。
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    StrCpy $NoShortcutMode $FhvNoShortcutMode
    Call CreateOrUpdateStartMenuShortcut
  ${EndIf}
!macroend
