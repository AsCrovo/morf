import type { MorfApi } from '../../shared/channels';

declare global {
  interface Window {
    morf: MorfApi;
  }
}

export {};
