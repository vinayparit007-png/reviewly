import { db } from "./db";

export interface User {
  id: string;
  email: string | null;
}

export class UserService extends BaseService {
  async getUserById(id: string): Promise<User | null> {
    const row = await db.findOne("users", id);
    return row ? normalizeUser(row) : null;
  }

  async deleteUser(id: string) {
    await db.remove("users", id);
    audit("delete", id);
  }
}

export const normalizeUser = (row: Record<string, unknown>): User => ({
  id: String(row.id),
  email: row.email ? String(row.email).toLowerCase() : null,
});

function audit(action: string, id: string) {
  console.log(action, id);
}
