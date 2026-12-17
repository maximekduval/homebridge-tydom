import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  CertificateStore,
  fetchDigestChallenge,
  fetchGatewayCertificate,
  isCertificateRejection,
  parseDigestChallenge,
  pinHost,
  unpinHost,
} from "../src/util/local-gateway.js";

/**
 * A throwaway self-signed certificate, made the way the gateway's is: no host
 * name in it, so a normal verification can never accept it. Skipped where
 * `openssl` is not installed rather than shipping a private key as a fixture.
 */
const workdir = mkdtempSync(join(tmpdir(), "tydom-local-"));
const makeCertificate = (name: string): { key: string; cert: string } | undefined => {
  const keyFile = join(workdir, `${name}.key`);
  const certFile = join(workdir, `${name}.crt`);
  const result = spawnSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile].concat([
      "-subj",
      "/CN=Tydom/O=Delta Dore",
      "-days",
      "2",
    ]),
    { stdio: "ignore" },
  );
  return result.status === 0
    ? { key: readFileSync(keyFile, "utf8"), cert: readFileSync(certFile, "utf8") }
    : undefined;
};

const gateway = makeCertificate("gateway");
const stranger = makeCertificate("stranger");
const CHALLENGE = 'Digest realm="Protected Area", qop="auth", nonce="abc123", opaque="xyz"';

describe.skipIf(!gateway || !stranger)("local gateway TLS", () => {
  const requests: Record<string, string | string[] | undefined>[] = [];
  const server = https.createServer({ key: gateway?.key, cert: gateway?.cert }, (req, res) => {
    requests.push(req.headers);
    res.writeHead(401, { "WWW-Authenticate": CHALLENGE });
    res.end();
  });
  let port = 0;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.close();
    rmSync(workdir, { recursive: true, force: true });
  });
  afterEach(() => {
    unpinHost("127.0.0.1");
    requests.length = 0;
  });

  const get = (host: string) =>
    new Promise<number>((resolve, reject) => {
      https
        .get({ host, port, family: 4, path: "/", agent: false }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
        .on("error", reject);
    });

  it("reads the certificate the gateway presents, and fingerprints it", async () => {
    const certificate = await fetchGatewayCertificate("127.0.0.1", { port });
    expect(new X509Certificate(certificate.pem).fingerprint256).toBe(certificate.fingerprint);
    expect(certificate.fingerprint).toBe(new X509Certificate(gateway!.cert).fingerprint256);
  });

  it("answers the login's first step with the Digest challenge, sending no credentials", async () => {
    const { pem } = await fetchGatewayCertificate("127.0.0.1", { port });
    const challenge = await fetchDigestChallenge({
      host: "127.0.0.1",
      port,
      uri: "/mediation/client?mac=001A25123456&appli=1",
      pem,
      userAgent: "test-agent",
    });
    expect(challenge).toMatchObject({
      realm: "Protected Area",
      qop: "auth",
      nonce: "abc123",
      uri: "/mediation/client?mac=001A25123456&appli=1",
    });
    const [sent] = requests;
    expect(sent?.["upgrade"]).toBe("websocket");
    expect(sent?.["authorization"]).toBeUndefined();
    expect(sent?.["user-agent"]).toBe("test-agent");
  });

  it("refuses a certificate other than the one trusted", async () => {
    const error = await fetchDigestChallenge({
      host: "127.0.0.1",
      port,
      uri: "/mediation/client",
      pem: stranger!.cert,
      userAgent: "test-agent",
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(isCertificateRejection(error)).toBe(true);
    expect(requests).toHaveLength(0);
  });

  it("holds connections to a pinned address to its certificate, and only that address", async () => {
    // Plain `https.get`, as `ws` does it: no TLS options of its own.
    await expect(get("127.0.0.1")).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });

    pinHost("127.0.0.1", gateway!.cert);
    await expect(get("127.0.0.1")).resolves.toBe(401);
    // Another name for the same machine is not the pinned address: still verified.
    await expect(get("localhost")).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });

    pinHost("127.0.0.1", stranger!.cert);
    await expect(get("127.0.0.1")).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });

    unpinHost("127.0.0.1");
    await expect(get("127.0.0.1")).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
  });
});

describe("parseDigestChallenge", () => {
  it("reads quoted and bare values, and keeps the uri it was asked for", () => {
    expect(parseDigestChallenge(`${CHALLENGE}, algorithm=MD5, stale=false`, "/x")).toEqual({
      realm: "Protected Area",
      qop: "auth",
      nonce: "abc123",
      opaque: "xyz",
      algorithm: "MD5",
      stale: "false",
      uri: "/x",
    });
  });

  it("falls back to qop=auth when the challenge names none", () => {
    expect(parseDigestChallenge('Digest realm="r", nonce="n"', "/x").qop).toBe("auth");
  });
});

describe("CertificateStore", () => {
  const dir = mkdtempSync(join(tmpdir(), "tydom-store-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("remembers a certificate per address across instances", () => {
    const path = join(dir, "nested", "certs.json");
    new CertificateStore(path).save("192.168.1.42", { fingerprint: "AA:BB", pem: "PEM-1" });
    new CertificateStore(path).save("192.168.1.64", { fingerprint: "CC:DD", pem: "PEM-2" });
    const store = new CertificateStore(path);
    expect(store.load("192.168.1.42")).toEqual({ fingerprint: "AA:BB", pem: "PEM-1" });
    expect(store.load("192.168.1.64")).toEqual({ fingerprint: "CC:DD", pem: "PEM-2" });
    expect(store.load("10.0.0.1")).toBeUndefined();
  });

  it("starts over rather than failing on a file that is not ours", () => {
    const path = join(dir, "garbage.json");
    writeFileSync(path, "not json");
    const store = new CertificateStore(path);
    expect(store.load("192.168.1.42")).toBeUndefined();
    store.save("192.168.1.42", { fingerprint: "AA", pem: "P" });
    expect(store.load("192.168.1.42")?.pem).toBe("P");
  });

  it("keeps nothing when there is nowhere to keep it", () => {
    const store = new CertificateStore(undefined);
    store.save("192.168.1.42", { fingerprint: "AA", pem: "P" });
    expect(store.load("192.168.1.42")).toBeUndefined();
  });
});
