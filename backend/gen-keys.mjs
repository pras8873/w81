// Run once:  node gen-keys.mjs
// Prints a signing key pair for the auth worker.
//   PRIVATE -> store as a Cloudflare secret:  npx wrangler secret put JWT_PRIVATE_JWK
//   PUBLIC  -> paste into wrangler.toml as JWT_PUBLIC_JWK
// Never commit or share the private key.
import { webcrypto as crypto } from "node:crypto";

const { publicKey, privateKey } = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
);
const kid = "k-" + new Date().toISOString().slice(0, 10) + "-" + crypto.randomUUID().slice(0, 8);
const priv = { ...(await crypto.subtle.exportKey("jwk", privateKey)), kid };
const pub = { ...(await crypto.subtle.exportKey("jwk", publicKey)), kid };

console.log("PRIVATE (secret, one line):\n" + JSON.stringify(priv) + "\n");
console.log("PUBLIC (goes in wrangler.toml):\n" + JSON.stringify(pub) + "\n");
