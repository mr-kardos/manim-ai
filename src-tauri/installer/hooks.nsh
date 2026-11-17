; Remove the private Python / Manim / LaTeX environment when the user ticks
; "delete app data" in the uninstaller. Projects in Documents\Manim AI are kept.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $DeleteAppDataCheckboxState = 1
    RMDir /r "$LOCALAPPDATA\ManimAI"
    ReadEnvStr $0 "ProgramData"
    RMDir /r "$0\ManimAI"
  ${EndIf}
!macroend
