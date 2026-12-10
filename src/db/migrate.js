const fs = require("node:fs");
const path = require("node:path");
const pool = require("./pool");

const migrationsDir = path.join(__dirname, "..", "..", "db", "migrations");

// Applies every db/migrations/*.sql file once, in filename order.
// Applied filenames are recorded in the schema_migrations table,
// so re-running this is safe and skips work already done.
// Each file runs in its own transaction: it applies fully or not at all.
async function runMigrations(dbPool = pool) {
    await dbPool.query(
        "CREATE TABLE IF NOT EXISTS schema_migrations (" +
            "filename TEXT PRIMARY KEY, " +
            "applied_at TIMESTAMPTZ NOT NULL DEFAULT now())"
    );

    const files = fs
        .readdirSync(migrationsDir)
        .filter((file) => file.endsWith(".sql"))
        .sort();

    for (const file of files) {
        const applied = await dbPool.query(
            "SELECT filename FROM schema_migrations WHERE filename = $1",
            [file]
        );

        if (applied.rows.length > 0) {
            console.log(`Migration already applied, skipping: ${file}`);
            continue;
        }

        const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
        const client = await dbPool.connect();

        try {
            await client.query("BEGIN");
            await client.query(sql);
            await client.query(
                "INSERT INTO schema_migrations (filename) VALUES ($1)",
                [file]
            );
            await client.query("COMMIT");
            console.log(`Migration applied: ${file}`);
        } catch (error) {
            await client.query("ROLLBACK");
            throw error;
        } finally {
            client.release();
        }
    }
}

module.exports = { runMigrations };
