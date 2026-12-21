declare module "@oh-my-pi/pi-ai" {
  import type { CompleteFn } from "../src/types.ts";
  export const completeSimple: CompleteFn;
}

declare module "@oh-my-pi/pi-coding-agent/config/registry" {
  import type { LookupSettingFn } from "../src/types.ts";
  export const lookup: LookupSettingFn;
}
