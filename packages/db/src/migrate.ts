import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { getConfig } from "@reviewly/shared";
import { createDb } from "./postgres";

/**
 * Apply migrations. The pgvector extension must exist BEFORE the first migration,
 * because the generated SQL already uses the `vector` column type.
 */
export async function runMigrations(url: string) {
  const { db, close } = createDb(url);
  try {
    await db.execute(sql`CREATE EXTENSION IF NOT EXISTS vector`);
    const migrationsFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
    await migrate(db, { migrationsFolder });
  } finally {
    await close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runMigrations(getConfig().DATABASE_URL)
    .then(() => {
      console.log("migrations applied");
    })
    .catch((err) => {
      console.error("migration failed:", err);
      process.exit(1);
    });
}
