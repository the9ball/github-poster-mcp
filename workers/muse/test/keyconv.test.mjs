import { generateKeyPairSync, createSign, createVerify } from "node:crypto";
import assert from "node:assert";

// src/index.js から変換関数を取り出す (export していないため該当部分を評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("function pkcs1ToPkcs8Der");
const end = src.indexOf("async function signJwt");
const fns = src.slice(start, end) + "\n;({ pkcs1ToPkcs8Der, pemToDer, b64url });";
const { pkcs1ToPkcs8Der, pemToDer, b64url } = eval(fns);

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs1Pem = privateKey.export({ type: "pkcs1", format: "pem" });
assert.ok(pkcs1Pem.includes("RSA PRIVATE KEY"), "pkcs1 pem expected");

const { der, isPkcs1 } = pemToDer(pkcs1Pem);
assert.equal(isPkcs1, true);
const keyDer = pkcs1ToPkcs8Der(der);
const key = await crypto.subtle.importKey("pkcs8", keyDer, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
const msg = new TextEncoder().encode("test.jwt.payload");
const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, msg);

// 検証は node:crypto 側で (署名が正しい形式で作れたことの確認)
const sigB64 = Buffer.from(sig).toString("base64");
const v = createVerify("RSA-SHA256"); v.update(msg);
assert.equal(v.verify(publicKey, Buffer.from(sigB64, "base64")), true);
console.log("keyconv test PASS (pkcs1 -> pkcs8 import + RS256 sign + verify)");
