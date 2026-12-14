import type { User } from "./users";

const users = new Map<string, User>();

export const db = {
  users: {
    get(id: string): User | undefined {
      return users.get(id);
    },
  },
  query(sql: string): unknown[] {
    return [sql];
  },
};
