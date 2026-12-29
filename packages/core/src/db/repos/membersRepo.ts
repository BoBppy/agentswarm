import type { SwarmDb } from '../sqlite.js';
import {
  NotFoundError,
  ValidationError,
  type Member,
  type MemberRole,
  type MemberWithToken,
} from '../../types.js';
import { generateToken, newId, nowIso, sha256Hex } from '../../utils.js';

interface MemberRow {
  id: string;
  name: string;
  display_name: string;
  role: MemberRole;
  token_hash: string;
  token_prefix: string;
  revoked_at: string | null;
  created_at: string;
  [key: string]: unknown;
}

function mapMember(row: MemberRow): Member {
  return {
    id: row.id,
    name: row.name,
    displayName: row.display_name,
    role: row.role,
    tokenPrefix: row.token_prefix,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

export class MembersRepo {
  constructor(private readonly db: SwarmDb) {}

  bootstrapAdmin(name = 'admin', fixedToken?: string): MemberWithToken | { member: Member; token: null } {
    return this.db.inImmediateTransaction(() => {
      const existing = this.db.get<MemberRow>(
        `SELECT * FROM members WHERE role = 'admin' AND revoked_at IS NULL ORDER BY created_at ASC LIMIT 1`,
      );
      if (existing) {
        return { member: mapMember(existing), token: null };
      }
      return this.issueToken({
        name,
        displayName: name,
        role: 'admin',
        fixedToken,
      });
    });
  }

  issueToken(input: {
    name: string;
    displayName?: string;
    role?: MemberRole;
    fixedToken?: string;
  }): MemberWithToken {
    const cleanName = input.name.trim().toLowerCase();
    if (!cleanName || !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(cleanName)) {
      throw new ValidationError(
        `Invalid member name "${input.name}": must be 1-40 chars [a-z0-9._-] starting with alphanumeric`,
      );
    }
    const role: MemberRole = input.role ?? 'member';
    const displayName = (input.displayName ?? input.name).trim() || cleanName;
    const rawToken = input.fixedToken?.trim() || generateToken('asw');
    const tokenHash = sha256Hex(rawToken);
    const tokenPrefix = rawToken.slice(0, 12);
    const now = nowIso();

    return this.db.inImmediateTransaction(() => {
      const existing = this.db.get<MemberRow>(
        `SELECT * FROM members WHERE name = ?`,
        cleanName,
      );
      if (existing) {
        this.db.run(
          `UPDATE members
           SET display_name = ?, role = ?, token_hash = ?, token_prefix = ?, revoked_at = NULL
           WHERE id = ?`,
          displayName,
          role,
          tokenHash,
          tokenPrefix,
          existing.id,
        );
        const updated = this.db.get<MemberRow>(`SELECT * FROM members WHERE id = ?`, existing.id)!;
        return { member: mapMember(updated), token: rawToken };
      }

      const id = newId('mem');
      this.db.run(
        `INSERT INTO members (id, name, display_name, role, token_hash, token_prefix, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
        id,
        cleanName,
        displayName,
        role,
        tokenHash,
        tokenPrefix,
        now,
      );
      const created = this.db.get<MemberRow>(`SELECT * FROM members WHERE id = ?`, id)!;
      return { member: mapMember(created), token: rawToken };
    });
  }

  revoke(memberIdOrName: string): Member {
    return this.db.inImmediateTransaction(() => {
      const row = this.db.get<MemberRow>(
        `SELECT * FROM members WHERE id = ? OR name = ?`,
        memberIdOrName,
        memberIdOrName.trim().toLowerCase(),
      );
      if (!row) {
        throw new NotFoundError(`Member not found: ${memberIdOrName}`);
      }
      const now = nowIso();
      this.db.run(`UPDATE members SET revoked_at = ? WHERE id = ?`, now, row.id);
      const updated = this.db.get<MemberRow>(`SELECT * FROM members WHERE id = ?`, row.id)!;
      return mapMember(updated);
    });
  }

  authenticateToken(rawToken: string): Member | null {
    const trimmed = rawToken.trim();
    if (!trimmed) return null;
    const hash = sha256Hex(trimmed);
    const row = this.db.get<MemberRow>(
      `SELECT * FROM members WHERE token_hash = ? AND revoked_at IS NULL`,
      hash,
    );
    return row ? mapMember(row) : null;
  }

  getById(id: string): Member | null {
    const row = this.db.get<MemberRow>(`SELECT * FROM members WHERE id = ?`, id);
    return row ? mapMember(row) : null;
  }

  getByName(name: string): Member | null {
    const row = this.db.get<MemberRow>(
      `SELECT * FROM members WHERE name = ?`,
      name.trim().toLowerCase(),
    );
    return row ? mapMember(row) : null;
  }

  list(includeRevoked = false): Member[] {
    const sql = includeRevoked
      ? `SELECT * FROM members ORDER BY created_at ASC`
      : `SELECT * FROM members WHERE revoked_at IS NULL ORDER BY created_at ASC`;
    return this.db.all<MemberRow>(sql).map(mapMember);
  }
}
