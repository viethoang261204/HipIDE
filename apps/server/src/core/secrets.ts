/** AES-256-GCM encrypted secret store backed by the `secrets` sqlite table. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { SecretStore } from "./context.ts";

const PREFIX = "v1";

function loadMasterKey(dataDir: string): Buffer {
  const file = path.join(dataDir, "master.key");
  const read = () => {
    const raw = fs.readFileSync(file, "utf8").trim();
    const key = Buffer.from(raw, "base64");
    if (key.length !== 32) throw new Error(`master.key không hợp lệ (${file}): cần 32 byte base64`);
    return key;
  };
  if (fs.existsSync(file)) return read();
  const key = crypto.randomBytes(32);
  try {
    fs.writeFileSync(file, key.toString("base64"), { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return read();
    throw e;
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* windows */
  }
  return key;
}

export function createSecretStore(db: DatabaseSync, dataDir: string): SecretStore {
  db.exec("CREATE TABLE IF NOT EXISTS secrets(key TEXT PRIMARY KEY, value TEXT)");
  const key = loadMasterKey(dataDir);
  const getStmt = db.prepare("SELECT value FROM secrets WHERE key = ?");
  const setStmt = db.prepare("INSERT INTO secrets(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const delStmt = db.prepare("DELETE FROM secrets WHERE key = ?");

  function encrypt(name: string, plain: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(name, "utf8"));
    const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return [PREFIX, iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
  }

  function decrypt(name: string, stored: string): string {
    const [v, ivB, tagB, ctB] = stored.split(":");
    if (v !== PREFIX || !ivB || !tagB || ctB === undefined) throw new Error("bad secret format");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB, "base64"));
    decipher.setAAD(Buffer.from(name, "utf8"));
    decipher.setAuthTag(Buffer.from(tagB, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(ctB, "base64")), decipher.final()]).toString("utf8");
  }

  return {
    get(name) {
      const row = getStmt.get(name) as { value: string | null } | undefined;
      if (!row || row.value == null) return null;
      try {
        return decrypt(name, row.value);
      } catch {
        // wrong master key or corrupted value: treat as missing (never throw secrets around)
        return null;
      }
    },
    set(name, value) {
      setStmt.run(name, encrypt(name, value));
    },
    delete(name) {
      delStmt.run(name);
    },
  };
}
