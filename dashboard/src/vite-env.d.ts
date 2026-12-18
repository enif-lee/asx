/// <reference types="vite/client" />

interface Window {
  __asxRefresh?: () => void;
  /** Seconds since the last keyboard or pointer event, published by the menubar. */
  __asxIdleSeconds?: number;
  __asxSetIdleSeconds?: (seconds: number) => void;
  __asxOnSystemWake?: () => void;
}
