----------------------------- MODULE AgentLock -----------------------------
(* The cross-process agent lock of agent-gateway-mcp/src/agentLock.ts.      *)
(* Each process in Procs is one gateway server running lock.run() for the   *)
(* same lock path with required: true, again and again: the lock of one     *)
(* checkout (workspace-<hash>.lock) or one slot of an agent (<id>.lock,     *)
(* <id>.1.lock, ...). Lock paths share no state, so one path is modeled.    *)
(* Every action is one file system call or one process event in the code;   *)
(* the comment on each action names it.                                     *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Procs,       \* gateway processes; a process id doubles as its pid
  MaxCrashes   \* how many gateway processes may die, at any step

VARIABLES
  pc,       \* pc[p]: the call process p makes next, or "dead"
  lockDir,  \* <lockDir>/<id>.lock exists
  pidFile,  \* <id>.lock/pid: "absent", "empty", or the pid written in it
  marker,   \* <id>.lock.recover exists
  child,    \* child[p]: the CLI that p's task started is still running
  crashes

vars == <<pc, lockDir, pidFile, marker, child, crashes>>

Init ==
  /\ pc = [p \in Procs |-> "mkdirLock"]
  /\ lockDir = FALSE
  /\ pidFile = "absent"
  /\ marker = FALSE
  /\ child = [p \in Procs |-> FALSE]
  /\ crashes = 0

Go(p, next) == pc' = [pc EXCEPT ![p] = next]

\* ownerExited(): the pid file holds the pid of a process that no longer exists.
OwnerExited == lockDir /\ pidFile \in Procs /\ pc[pidFile] = "dead"

\* acquireLock: fs.mkdir(lockPath). EEXIST sends the caller to ownerExited().
MkdirLock(p) ==
  /\ pc[p] = "mkdirLock"
  /\ IF lockDir
       THEN Go(p, "readOwner") /\ UNCHANGED lockDir
       ELSE lockDir' = TRUE /\ Go(p, "createPidFile")
  /\ UNCHANGED <<pidFile, marker, child, crashes>>

\* acquireLock: fs.writeFile(pid) creates the file empty ...
CreatePidFile(p) ==
  /\ pc[p] = "createPidFile"
  /\ IF lockDir
       THEN pidFile' = "empty" /\ Go(p, "writePid")
       ELSE UNCHANGED pidFile /\ Go(p, "mkdirLock")   \* ENOENT: owner could not be recorded
  /\ UNCHANGED <<lockDir, marker, child, crashes>>

\* ... and then writes process.pid into it.
WritePid(p) ==
  /\ pc[p] = "writePid"
  /\ pidFile' = IF lockDir THEN p ELSE pidFile
  /\ Go(p, "startTask")
  /\ UNCHANGED <<lockDir, marker, child, crashes>>

\* AgentLock.run: task(). registry.execute -> adapter -> runProcess spawns the CLI.
StartTask(p) ==
  /\ pc[p] = "startTask"
  /\ child' = [child EXCEPT ![p] = TRUE]
  /\ Go(p, "taskRunning")
  /\ UNCHANGED <<lockDir, pidFile, marker, crashes>>

\* runProcess: the CLI closes (or is killed on timeout or cancel) and task() settles.
TaskEnds(p) ==
  /\ pc[p] = "taskRunning"
  /\ child' = [child EXCEPT ![p] = FALSE]
  /\ Go(p, "releaseUnlinkPid")
  /\ UNCHANGED <<lockDir, pidFile, marker, crashes>>

\* release -> removeLock: fs.rm(lockPath, recursive) unlinks the pid file ...
ReleaseUnlinkPid(p) ==
  /\ pc[p] = "releaseUnlinkPid"
  /\ pidFile' = IF lockDir THEN "absent" ELSE pidFile
  /\ Go(p, "releaseRmdir")
  /\ UNCHANGED <<lockDir, marker, child, crashes>>

\* ... and then removes the directory. Errors are swallowed.
ReleaseRmdir(p) ==
  /\ pc[p] = "releaseRmdir"
  /\ lockDir' = IF pidFile = "absent" THEN FALSE ELSE lockDir
  /\ Go(p, "mkdirLock")
  /\ UNCHANGED <<pidFile, marker, child, crashes>>

\* recoverAbandonedLock: the first ownerExited(). False means sleep and retry.
ReadOwner(p) ==
  /\ pc[p] = "readOwner"
  /\ Go(p, IF OwnerExited THEN "mkdirMarker" ELSE "mkdirLock")
  /\ UNCHANGED <<lockDir, pidFile, marker, child, crashes>>

\* recoverAbandonedLock: fs.mkdir(recoveryPath). Failure means sleep and retry.
MkdirMarker(p) ==
  /\ pc[p] = "mkdirMarker"
  /\ IF marker
       THEN Go(p, "mkdirLock") /\ UNCHANGED marker
       ELSE marker' = TRUE /\ Go(p, "rereadOwner")
  /\ UNCHANGED <<lockDir, pidFile, child, crashes>>

\* recoverAbandonedLock: the second ownerExited(), made while holding the marker.
RereadOwner(p) ==
  /\ pc[p] = "rereadOwner"
  /\ Go(p, IF OwnerExited THEN "recoverUnlinkPid" ELSE "rmMarker")
  /\ UNCHANGED <<lockDir, pidFile, marker, child, crashes>>

\* recoverAbandonedLock: fs.rm(lockPath, recursive) unlinks the pid file ...
RecoverUnlinkPid(p) ==
  /\ pc[p] = "recoverUnlinkPid"
  /\ pidFile' = IF lockDir THEN "absent" ELSE pidFile
  /\ Go(p, "recoverRmdir")
  /\ UNCHANGED <<lockDir, marker, child, crashes>>

\* ... and then removes the directory. ENOTEMPTY is caught and reported as not recovered.
RecoverRmdir(p) ==
  /\ pc[p] = "recoverRmdir"
  /\ lockDir' = IF pidFile = "absent" THEN FALSE ELSE lockDir
  /\ Go(p, "rmMarker")
  /\ UNCHANGED <<pidFile, marker, child, crashes>>

\* recoverAbandonedLock: finally removeLock(recoveryPath), then back to the mkdir loop.
RmMarker(p) ==
  /\ pc[p] = "rmMarker"
  /\ marker' = FALSE
  /\ Go(p, "mkdirLock")
  /\ UNCHANGED <<lockDir, pidFile, child, crashes>>

\* The gateway process dies (SIGTERM or SIGKILL from the MCP client, a crash). Nothing
\* in index.ts or runner.ts stops the CLI then: runProcess spawns it detached, in its
\* own process group, and kills it only on timeout or cancel.
Crash(p) ==
  /\ pc[p] # "dead"
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ Go(p, "dead")
  /\ UNCHANGED <<lockDir, pidFile, marker, child>>

\* The CLI left behind by a dead gateway finishes on its own.
OrphanExits(p) ==
  /\ pc[p] = "dead"
  /\ child[p]
  /\ child' = [child EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<pc, lockDir, pidFile, marker, crashes>>

Next ==
  \E p \in Procs :
    \/ MkdirLock(p) \/ CreatePidFile(p) \/ WritePid(p)
    \/ StartTask(p) \/ TaskEnds(p)
    \/ ReleaseUnlinkPid(p) \/ ReleaseRmdir(p)
    \/ ReadOwner(p) \/ MkdirMarker(p) \/ RereadOwner(p)
    \/ RecoverUnlinkPid(p) \/ RecoverRmdir(p) \/ RmMarker(p)
    \/ Crash(p) \/ OrphanExits(p)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
HolderSteps == {"createPidFile", "writePid", "startTask", "taskRunning",
                "releaseUnlinkPid", "releaseRmdir"}
RecoverSteps == {"rereadOwner", "recoverUnlinkPid", "recoverRmdir", "rmMarker"}

TypeOK ==
  /\ pc \in [Procs -> HolderSteps \cup RecoverSteps \cup {"mkdirLock", "readOwner", "mkdirMarker", "dead"}]
  /\ lockDir \in BOOLEAN
  /\ pidFile \in Procs \cup {"absent", "empty"}
  /\ marker \in BOOLEAN
  /\ child \in [Procs -> BOOLEAN]
  /\ crashes \in 0..MaxCrashes

\* Gate. No two living gateway processes hold this lock at the same time.
OneLockHolder == Cardinality({p \in Procs : pc[p] \in HolderSteps}) <= 1

\* The promise to the user. No two CLIs run a task under this lock at the same time.
OneWriterAtATime == Cardinality({p \in Procs : child[p]}) <= 1

\* A lock that nobody holds can always be taken again without deleting it by hand.
MarkerLeaked == marker /\ \A p \in Procs : pc[p] \notin RecoverSteps
NoStuckLock ==
  ~ /\ lockDir
    /\ \A p \in Procs : pc[p] \notin HolderSteps \cup {"recoverUnlinkPid", "recoverRmdir"}
    /\ \/ pidFile \notin Procs
       \/ pc[pidFile] = "dead" /\ MarkerLeaked
=============================================================================
