import { createHash, randomBytes } from "node:crypto";

const [user] = process.argv.slice(2);
if (!user || !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(user)) {
  console.error("Usage: npm run token -- alice");
  process.exit(1);
}
const token = randomBytes(32).toString("base64url");
const hash = createHash("sha256").update(token).digest("hex");
console.error("Jeton personnel à conserver hors du dépôt et des journaux");
console.error(token);
console.log(JSON.stringify({ [user]: hash }));
