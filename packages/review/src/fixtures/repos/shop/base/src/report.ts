import { db } from "./db";

export function monthlyReport(month: string) {
  return db.query("SELECT * FROM orders WHERE month = ?");
}
