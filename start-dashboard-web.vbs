Option Explicit
Dim WshShell, fso, scriptDir, batPath, exitMarker, logPath, fallbackLogPath, cmd, shouldOpen, i, ready, failedEarly

Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
batPath = scriptDir & "\start-dashboard-web.bat"
exitMarker = scriptDir & "\start-dashboard-web.exit.log"
logPath = scriptDir & "\start-dashboard-web.log"
fallbackLogPath = scriptDir & "\start-dashboard-web-fallback.log"

shouldOpen = False
For i = 0 To WScript.Arguments.Count - 1
    If LCase(WScript.Arguments(i)) = "--open" Then
        shouldOpen = True
    End If
Next

Function IsHostReady()
    Dim req
    IsHostReady = False
    On Error Resume Next
    Set req = CreateObject("MSXML2.ServerXMLHTTP.6.0")
    req.setTimeouts 500, 500, 500, 500
    req.Open "GET", "http://127.0.0.1:6769/web-index.html", False
    req.Send
    If Err.Number = 0 Then
        If req.Status = 200 Then
            IsHostReady = True
        End If
    End If
    Err.Clear
    On Error GoTo 0
End Function

ready = IsHostReady()
failedEarly = False

If Not ready Then
    On Error Resume Next
    If fso.FileExists(exitMarker) Then fso.DeleteFile exitMarker, True
    On Error GoTo 0

    cmd = WshShell.ExpandEnvironmentStrings("%ComSpec%") & " /d /c call """ & batPath & """ --run"
    WshShell.Run cmd, 0, False
    If shouldOpen Then
        WScript.Sleep 1500
        ' First run after a pull rebuilds Electron/main (can take >10 min); wait up to ~15 min.
        For i = 1 To 1800
            If IsHostReady() Then
                ready = True
                Exit For
            End If
            If fso.FileExists(exitMarker) Then
                failedEarly = True
                Exit For
            End If
            WScript.Sleep 500
        Next
    End If
End If

If shouldOpen Then
    If ready Then
        WshShell.Run "http://127.0.0.1:6769/web-index.html", 1, False
    Else
        Dim msg, activeLog
        activeLog = logPath
        If fso.FileExists(fallbackLogPath) Then
            If Not fso.FileExists(logPath) Then
                activeLog = fallbackLogPath
            ElseIf fso.GetFile(fallbackLogPath).DateLastModified > fso.GetFile(logPath).DateLastModified Then
                activeLog = fallbackLogPath
            End If
        End If
        If failedEarly Then
            msg = "Orca Host failed to start (exited early)." & vbCrLf & "Check log: " & activeLog
        Else
            msg = "Orca Host did not respond on port 6769 within 15 minutes." & vbCrLf & "Check log: " & activeLog
        End If
        MsgBox msg, vbExclamation, "Orca Host"
    End If
End If
