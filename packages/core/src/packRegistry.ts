import {
  NotFoundError,
  ValidationError,
  type PackDefinition,
  type PackToolDefinition,
  type WorkItem,
} from './types.js';

/**
 * Built-in Layer A fallback pack with zero domain coupling.
 */
export const genericPack: PackDefinition = {
  id: 'generic',
  name: 'Generic Collaboration Pack',
  description: 'Domain-agnostic multi-agent task coordination pack.',
  itemTypeLabel: 'WorkItem',
  defaultCategories: ['general', 'research', 'ops', 'analysis'],
  uiColumns: [
    { key: 'slug', label: 'ITEM', width: 22 },
    { key: 'category', label: 'CAT', width: 10 },
    { key: 'status', label: 'STATUS', width: 10 },
    { key: 'agents', label: 'AGENTS', width: 6, align: 'right' },
    { key: 'claims', label: 'CLAIMS', width: 6, align: 'right' },
    { key: 'deadEnds', label: 'DEAD', width: 5, align: 'right' },
  ],
  validateItemMetadata(metadata: Record<string, unknown>) {
    return {
      valid: true,
      errors: [],
      normalized: { ...metadata },
    };
  },
  formatWarBoardValues(item: WorkItem) {
    return {
      slug: item.slug,
      category: item.category,
      status: item.status,
    };
  },
  terminalStates: ['DONE', 'CLOSED'],
  defaultTerminalStatus: 'DONE',
  postmortemScopes: ['POSTMORTEM', 'DISTILL'],
  tools: [],
};

/**
 * Registry validating and managing Layer B PackDefinitions.
 */
export class PackRegistry {
  private readonly packs = new Map<string, PackDefinition>();

  constructor(initialPacks: readonly PackDefinition[] = []) {
    this.register(genericPack);
    for (const pack of initialPacks) {
      this.register(pack);
    }
  }

  register(pack: PackDefinition): void {
    if (!pack.id || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(pack.id)) {
      throw new ValidationError(`Invalid pack id: "${pack.id}"`);
    }
    if (!pack.terminalStates || pack.terminalStates.length === 0) {
      throw new ValidationError(`Pack "${pack.id}" must declare at least one terminal state`);
    }
    if (!pack.terminalStates.includes(pack.defaultTerminalStatus)) {
      throw new ValidationError(
        `Pack "${pack.id}" defaultTerminalStatus "${pack.defaultTerminalStatus}" must be listed in terminalStates`,
      );
    }
    if (!Array.isArray(pack.uiColumns) || pack.uiColumns.length === 0) {
      throw new ValidationError(`Pack "${pack.id}" must declare at least one UI column`);
    }
    const seenTools = new Set<string>();
    for (const tool of pack.tools ?? []) {
      if (!tool.name || !/^[a-z][a-z0-9_]{1,63}$/.test(tool.name)) {
        throw new ValidationError(
          `Pack "${pack.id}" has invalid tool name "${tool.name}"`,
        );
      }
      if (seenTools.has(tool.name)) {
        throw new ValidationError(
          `Pack "${pack.id}" has duplicate tool "${tool.name}"`,
        );
      }
      seenTools.add(tool.name);
    }
    this.packs.set(pack.id, pack);
  }

  has(packId: string): boolean {
    return this.packs.has(packId);
  }

  get(packId: string): PackDefinition {
    const pack = this.packs.get(packId);
    if (!pack) {
      throw new NotFoundError(`Pack not registered: "${packId}"`);
    }
    return pack;
  }

  getOrGeneric(packId: string): PackDefinition {
    return this.packs.get(packId) ?? genericPack;
  }

  list(): PackDefinition[] {
    return [...this.packs.values()];
  }

  isTerminalStatus(packId: string, status: string): boolean {
    const pack = this.getOrGeneric(packId);
    return pack.terminalStates.includes(status);
  }

  findTool(toolName: string, packId?: string): { pack: PackDefinition; tool: PackToolDefinition } | null {
    if (packId) {
      const pack = this.packs.get(packId);
      const tool = pack?.tools.find((t) => t.name === toolName);
      return pack && tool ? { pack, tool } : null;
    }
    for (const pack of this.packs.values()) {
      const tool = pack.tools.find((t) => t.name === toolName);
      if (tool) return { pack, tool };
    }
    return null;
  }

  listTools(packId?: string): Array<{ packId: string; tool: PackToolDefinition }> {
    if (packId) {
      const pack = this.getOrGeneric(packId);
      return pack.tools.map((tool) => ({ packId: pack.id, tool }));
    }
    const out: Array<{ packId: string; tool: PackToolDefinition }> = [];
    for (const pack of this.packs.values()) {
      for (const tool of pack.tools) {
        out.push({ packId: pack.id, tool });
      }
    }
    return out;
  }
}
