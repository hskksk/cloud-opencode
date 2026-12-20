export interface DrivePaths {
  readonly driveRoot: string;
  readonly runtimeAgentDir: string;
  readonly metaPath: string;
  readonly turnsDir: string;
  readonly ackDir: string;
  readonly tmpDir: string;
  readonly sessionStatePath: string;
  readonly workspacePath: string;
  turnDir(turnId: string): string;
  turnStatePath(turnId: string): string;
  eventsPath(turnId: string): string;
  ackPath(turnId: string): string;
  stagingWorkspacePath(operationId: string): string;
}

export function createDrivePaths(driveRoot: string): DrivePaths {
  const root = driveRoot.replace(/\/+$/, '') || '/';
  const runtimeAgentDir = `${root}/.runtime-agent`;
  const turnsDir = `${runtimeAgentDir}/turns`;
  const ackDir = `${runtimeAgentDir}/ack`;
  const tmpDir = `${runtimeAgentDir}/tmp`;
  return {
    driveRoot: root,
    runtimeAgentDir,
    metaPath: `${runtimeAgentDir}/meta.json`,
    turnsDir,
    ackDir,
    tmpDir,
    sessionStatePath: `${runtimeAgentDir}/session.json`,
    workspacePath: `${root}/workspace`,
    turnDir: (turnId) => `${turnsDir}/${turnId}`,
    turnStatePath: (turnId) => `${turnsDir}/${turnId}/state.json`,
    eventsPath: (turnId) => `${turnsDir}/${turnId}/events.ndjson`,
    ackPath: (turnId) => `${ackDir}/${turnId}.json`,
    stagingWorkspacePath: (operationId) => `${tmpDir}/workspace-${operationId}`,
  };
}
