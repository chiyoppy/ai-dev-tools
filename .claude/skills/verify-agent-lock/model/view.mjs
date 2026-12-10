// Plain-words view of AgentLock.tla for the pstack statechart skill.
export const title = "Agent lock shared by gateway processes";

const HOLDER = ["createPidFile", "writePid", "startTask", "taskRunning", "releaseUnlinkPid", "releaseRmdir"];
const REMOVING = ["recoverUnlinkPid", "recoverRmdir"];
const truthy = (value) => value === true || value === "TRUE";

export const state = (v) => {
  const running = Object.values(v.child).filter(truthy).length;
  const holderAlive = Object.values(v.pc).some((step) => HOLDER.includes(step));
  let lock = "Lock free";
  if (truthy(v.lockDir)) {
    if (v.pidFile in v.pc) lock = v.pc[v.pidFile] === "dead" ? "Lock left by a dead gateway" : "Lock held";
    else if (holderAlive) lock = "Lock being taken or released";
    else if (Object.values(v.pc).some((step) => REMOVING.includes(step))) lock = "Dead gateway's lock being removed";
    else lock = "Lock directory with no owner recorded";
  }
  const clis = running === 0 ? "no CLI running" : running === 1 ? "one CLI running" : `${running} CLIs running at once`;
  return `${lock}, ${clis}`;
};

const STEPS = {
  MkdirLock: "a gateway tries to create the lock directory",
  CreatePidFile: "the new holder creates its pid file",
  WritePid: "the new holder writes its pid",
  StartTask: "the holder starts its CLI",
  TaskEnds: "the holder's CLI finishes",
  ReleaseUnlinkPid: "the holder deletes its pid file",
  ReleaseRmdir: "the holder removes the lock directory",
  ReadOwner: "a waiting gateway checks whether the owner is alive",
  MkdirMarker: "a waiting gateway tries to take the recovery marker",
  RereadOwner: "the gateway with the marker checks the owner again",
  RecoverUnlinkPid: "the gateway with the marker deletes the dead owner's pid file",
  RecoverRmdir: "the gateway with the marker removes the dead owner's lock directory",
  RmMarker: "the gateway with the marker removes the marker",
  Crash: "a gateway process dies",
  OrphanExits: "the CLI of a dead gateway finishes",
};
export const step = (action) => STEPS[action] ?? action;

export const group = (v) => {
  const label = state(v);
  if (label.includes("at once") || label.includes("no owner recorded")) return "Broken";
  return label.startsWith("Lock left") ? "Recovering" : "Normal";
};
export const colors = { Normal: "blue", Recovering: "yellow", Broken: "orange" };
