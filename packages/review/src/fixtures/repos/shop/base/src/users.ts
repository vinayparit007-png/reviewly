import { db } from "./db";

export interface User {
  id: string;
  email: string | null;
  name: string;
}

export async function findUser(id: string): Promise<User | null> {
  return db.users.get(id) ?? null;
}

export async function getDisplayName(id: string): Promise<string> {
  const user = await findUser(id);
  if (!user) return "unknown";
  return user.name.trim();
}
