; Additions to electron-builder's setup wizard.

; The app needs Blender, so say so now instead of when it is first opened.
; Silent installs do not ask.
!macro customInstall
  StrCpy $R1 ""
  ReadRegStr $R0 HKCR "blendfile\shell\open\command" ""
  ${If} $R0 != ""
  ${OrIf} ${FileExists} "$PROGRAMFILES64\Blender Foundation\Blender *"
  ${OrIf} ${FileExists} "$PROGRAMFILES32\Steam\steamapps\common\Blender\blender.exe"
    StrCpy $R1 "found"
  ${EndIf}
  ${If} $R1 == ""
    MessageBox MB_YESNO|MB_ICONINFORMATION "Blenderizer works inside Blender, which was not found on this computer.$\r$\n$\r$\nOpen Blender's download page? You need version 4.5 or later." /SD IDNO IDNO +2
    ExecShell "open" "https://www.blender.org/download/"
  ${EndIf}
!macroend
