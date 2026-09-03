export type VaultStatus = 'running' | 'stopped' | 'not_found';

export interface VaultInfo {
  containerName: string;
  imageName: string;
  status: VaultStatus;
  containerId?: string;
  uptime?: string;
  users: VaultUser[];
  hostStorageDir: string;
}

export interface VaultUser {
  username: string;
  uid?: number;
  homeDir: string;
  credentials: {
    claude?: boolean;
    codex?: boolean;
    agy?: boolean;
    grok?: boolean;
    cursor?: boolean;
    [key: string]: boolean | undefined;
  };
}

export interface DockerExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
