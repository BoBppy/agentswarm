import type { PackDefinition } from '@agentswarm/core';
import { ctfPack } from './ctf/pack.js';
import { devPack } from './dev/pack.js';

export * from './ctf/index.js';
export * from './dev/index.js';

export const BUILTIN_PACKS: readonly PackDefinition[] = [ctfPack, devPack];
