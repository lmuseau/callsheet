import { randomBytes } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  decryptToken,
  encryptToken,
  isEncryptedToken,
  resetEncryptionKeyCache,
} from "./crypto.js";
import { EncryptionConfigError, TokenDecryptionError } from "./errors.js";

const VALID_KEY = randomBytes(32).toString("hex");
const OTHER_KEY = randomBytes(32).toString("hex");

/** A realistic TikTok-shaped token. */
const SAMPLE_TOKEN = "act.1a2b3c4d5e6f7g8h9i0j!1234567890abcdefghijklmnopqrstuvwxyz";

function setKey(key: string | undefined): void {
  if (key === undefined) {
    delete process.env["ENCRYPTION_KEY"];
  } else {
    process.env["ENCRYPTION_KEY"] = key;
  }
  resetEncryptionKeyCache();
}

beforeEach(() => {
  setKey(VALID_KEY);
});

afterEach(() => {
  setKey(undefined);
});

describe("encryptToken / decryptToken", () => {
  it("round-trips a token", () => {
    expect(decryptToken(encryptToken(SAMPLE_TOKEN))).toBe(SAMPLE_TOKEN);
  });

  it("round-trips unicode and long tokens", () => {
    const tricky = `${"🎬".repeat(64)}—ünïcodé—${"x".repeat(4096)}`;
    expect(decryptToken(encryptToken(tricky))).toBe(tricky);
  });

  it("produces a different ciphertext each time (fresh IV per call)", () => {
    const first = encryptToken(SAMPLE_TOKEN);
    const second = encryptToken(SAMPLE_TOKEN);

    expect(first).not.toBe(second);
    // Same key + same plaintext must not reuse an IV.
    expect(first.split(".")[1]).not.toBe(second.split(".")[1]);
    expect(decryptToken(first)).toBe(SAMPLE_TOKEN);
    expect(decryptToken(second)).toBe(SAMPLE_TOKEN);
  });

  it("emits the documented v1 wire format", () => {
    const payload = encryptToken(SAMPLE_TOKEN);
    const segments = payload.split(".");

    expect(segments).toHaveLength(4);
    expect(segments[0]).toBe("v1");
    expect(Buffer.from(segments[1] ?? "", "base64url")).toHaveLength(12);
    expect(Buffer.from(segments[2] ?? "", "base64url")).toHaveLength(16);
    expect(isEncryptedToken(payload)).toBe(true);
  });

  it("never contains the plaintext", () => {
    expect(encryptToken(SAMPLE_TOKEN)).not.toContain(SAMPLE_TOKEN);
  });

  it("rejects an empty plaintext", () => {
    expect(() => encryptToken("")).toThrow(TypeError);
  });
});

describe("tamper detection", () => {
  it("rejects a modified ciphertext", () => {
    const [version, iv, tag, ciphertext] = encryptToken(SAMPLE_TOKEN).split(".") as [
      string,
      string,
      string,
      string,
    ];

    // Flip one byte of the ciphertext.
    const bytes = Buffer.from(ciphertext, "base64url");
    bytes.writeUInt8(bytes.readUInt8(0) ^ 0xff, 0);

    expect(() =>
      decryptToken([version, iv, tag, bytes.toString("base64url")].join(".")),
    ).toThrow(TokenDecryptionError);
  });

  it("rejects a modified auth tag", () => {
    const [version, iv, tag, ciphertext] = encryptToken(SAMPLE_TOKEN).split(".") as [
      string,
      string,
      string,
      string,
    ];

    const bytes = Buffer.from(tag, "base64url");
    bytes.writeUInt8(bytes.readUInt8(0) ^ 0xff, 0);

    expect(() =>
      decryptToken([version, iv, bytes.toString("base64url"), ciphertext].join(".")),
    ).toThrow(TokenDecryptionError);
  });

  it("rejects a truncated auth tag", () => {
    const [version, iv, tag, ciphertext] = encryptToken(SAMPLE_TOKEN).split(".") as [
      string,
      string,
      string,
      string,
    ];

    const truncated = Buffer.from(tag, "base64url").subarray(0, 8).toString("base64url");

    expect(() => decryptToken([version, iv, truncated, ciphertext].join("."))).toThrow(
      TokenDecryptionError,
    );
  });

  it("rejects a malformed payload", () => {
    expect(() => decryptToken("not-a-payload")).toThrow(TokenDecryptionError);
    expect(() => decryptToken("")).toThrow(TokenDecryptionError);
    expect(() => decryptToken("v1.only.three")).toThrow(TokenDecryptionError);
  });

  it("rejects an unknown format version", () => {
    const payload = encryptToken(SAMPLE_TOKEN).replace(/^v1\./, "v2.");
    expect(() => decryptToken(payload)).toThrow(TokenDecryptionError);
  });

  it("rejects a payload encrypted under a different key", () => {
    const payload = encryptToken(SAMPLE_TOKEN);

    setKey(OTHER_KEY);

    expect(() => decryptToken(payload)).toThrow(TokenDecryptionError);
  });
});

describe("additional authenticated data", () => {
  const aad = "tiktok:account_01HQ8XZ";

  it("round-trips when the AAD matches", () => {
    expect(decryptToken(encryptToken(SAMPLE_TOKEN, aad), aad)).toBe(SAMPLE_TOKEN);
  });

  it("rejects a ciphertext replayed under a different account", () => {
    const payload = encryptToken(SAMPLE_TOKEN, aad);
    expect(() => decryptToken(payload, "tiktok:account_OTHER")).toThrow(TokenDecryptionError);
  });

  it("rejects a missing AAD when one was used", () => {
    const payload = encryptToken(SAMPLE_TOKEN, aad);
    expect(() => decryptToken(payload)).toThrow(TokenDecryptionError);
  });

  it("rejects an unexpected AAD when none was used", () => {
    const payload = encryptToken(SAMPLE_TOKEN);
    expect(() => decryptToken(payload, aad)).toThrow(TokenDecryptionError);
  });
});

describe("key validation", () => {
  it("rejects a missing key", () => {
    setKey(undefined);
    expect(() => encryptToken(SAMPLE_TOKEN)).toThrow(EncryptionConfigError);
  });

  it("rejects an empty key", () => {
    setKey("   ");
    expect(() => encryptToken(SAMPLE_TOKEN)).toThrow(EncryptionConfigError);
  });

  it("rejects a key that is not 32 bytes", () => {
    setKey(randomBytes(31).toString("hex"));
    expect(() => encryptToken(SAMPLE_TOKEN)).toThrow(/32 bytes/);
  });

  it("rejects a non-hex key", () => {
    setKey("z".repeat(64));
    expect(() => encryptToken(SAMPLE_TOKEN)).toThrow(/hex-encoded/);
  });

  it("never includes the key material in the error", () => {
    const badKey = `${randomBytes(20).toString("hex")}deadbeef`;
    setKey(badKey);

    try {
      encryptToken(SAMPLE_TOKEN);
      expect.unreachable("expected encryptToken to throw");
    } catch (error) {
      expect(String(error)).not.toContain(badKey);
    }
  });
});
