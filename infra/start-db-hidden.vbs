' Start the Nelabs Search PostgreSQL with a HIDDEN CONSOLE.
'
' WHY THIS FILE EXISTS
' --------------------
' postgres.exe was being started by the watchdogs with no console at all
' (node `windowsHide: true` / python `DETACHED_PROCESS | CREATE_NO_WINDOW`).
' On Windows every backend PostgreSQL forks is a console program, and a
' console program started with no inherited console gets a BRAND NEW console
' allocated by Windows - so every single database connection popped a visible
' Windows Terminal window on the desktop. Closing one of those windows sent
' CTRL_CLOSE to the backend, which killed it mid-COMMIT (logged as exception
' 0xC000013A) and made the postmaster reinitialise.
'
' Fix: run postmaster with a console that exists but is hidden (WScript.Shell
' window style 0). Every backend inherits that one hidden console, so no
' window is ever created and no CTRL_CLOSE event can reach the database.
'
' Logs still land on disk via PostgreSQL's own logging_collector.
'
' Idempotent: callers must check that port 5433 is down before running this.
'   wscript.exe "C:\...\nelabs-search\infra\start-db-hidden.vbs"

Option Explicit
Dim sh, fso, root, pgBin, pgData, logDir, q, cmd

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

' repo root = parent folder of infra\
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
pgBin = root & "\.data\pgvenv\Lib\site-packages\pgserver\pginstall\bin\postgres.exe"
pgData = root & "\.data\pgdata"
logDir = root & "\.data\pglogs"

If Not fso.FileExists(pgBin) Then
  WScript.Quit 2
End If
If Not fso.FolderExists(pgData) Then
  WScript.Quit 3
End If
If Not fso.FolderExists(logDir) Then
  fso.CreateFolder logDir
End If

' Single instance: two watchers (the 20s SearchInk watchdog and the 5-minute
' cron keeper) can both notice the database down at the same moment. If a
' postmaster already exists, do nothing - a second one would only fight for
' port 5433 and leave a failed-start log line behind.
Dim svc, procs
Set svc = GetObject("winmgmts:root\cimv2")
Set procs = svc.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name='postgres.exe'")
If procs.Count > 0 Then
  WScript.Quit 0
End If

q = Chr(34)
cmd = q & pgBin & q & " -D " & q & pgData & q & _
      " -p 5433 -c listen_addresses=127.0.0.1" & _
      " -c logging_collector=on -c log_destination=stderr" & _
      " -c log_directory=" & q & logDir & q & _
      " -c log_filename=postgres-%Y-%m-%d.log"

' 0 = create the console HIDDEN (this is the whole point), False = do not wait
sh.Run cmd, 0, False
