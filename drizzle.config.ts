import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./packages/core/src/db/schema.ts",
  out: "./packages/core/migrations/drizzle",
  dbCredentials: {
    url:
      process.env["DATABASE_URL"] ??
      "postgresql://narrative:narrative_dev_password@127.0.0.1:5432/narrative_maestro"
  },
  migrations: {
    table: "__drizzle_migrations",
    schema: "public"
  }
});
